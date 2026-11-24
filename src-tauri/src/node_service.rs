use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use crossbeam_channel::{after, bounded, never, select_biased, Receiver, Sender, TrySendError};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use tauri::{path::BaseDirectory, AppHandle, Manager};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(45);
const QUEUE_SIZE: usize = 4;
const MAX_REQUEST: usize = 65_536;
const MAX_RESPONSE: usize = 262_144;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ServiceError {
    Busy,
    Start,
    Closed,
    Protocol,
    RequestTooLarge,
    Timeout,
}

#[derive(Default)]
pub(crate) struct NodeService {
    supervisor: Mutex<SupervisorState>,
    next_id: AtomicU64,
}

#[derive(Default)]
enum SupervisorState {
    #[default]
    Dormant,
    Running(Supervisor),
    Closed,
}

struct Supervisor {
    jobs: Sender<Job>,
    stop: Sender<()>,
    thread: JoinHandle<()>,
}

struct Job {
    id: u64,
    data: Vec<u8>,
    deadline: Instant,
    reply: Sender<Result<Value, ServiceError>>,
}

#[derive(Serialize)]
struct Request<'a, T> {
    id: u64,
    method: &'static str,
    input: &'a T,
}

#[derive(Deserialize)]
struct Response {
    id: u64,
    result: Value,
}

impl NodeService {
    pub(crate) fn call<T: Serialize, R: DeserializeOwned>(
        &self,
        app: &AppHandle,
        method: &'static str,
        input: &T,
    ) -> Result<R, ServiceError> {
        self.call_with(|| worker_command(app), method, input, REQUEST_TIMEOUT)
    }

    fn call_with<T: Serialize, R: DeserializeOwned>(
        &self,
        command: impl FnOnce() -> Result<Command, ServiceError>,
        method: &'static str,
        input: &T,
        timeout: Duration,
    ) -> Result<R, ServiceError> {
        let deadline = Instant::now() + timeout;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut data = serde_json::to_vec(&Request { id, method, input })
            .map_err(|_| ServiceError::Protocol)?;
        if data.len() >= MAX_REQUEST {
            return Err(ServiceError::RequestTooLarge);
        }
        data.push(b'\n');

        let (reply, output) = bounded(1);
        {
            let mut state = self.supervisor.lock().map_err(|_| ServiceError::Closed)?;
            if matches!(*state, SupervisorState::Dormant) {
                *state = SupervisorState::Running(Supervisor::start(command()?)?);
            }
            let SupervisorState::Running(supervisor) = &*state else {
                return Err(ServiceError::Closed);
            };
            supervisor
                .jobs
                .try_send(Job {
                    id,
                    data,
                    deadline,
                    reply,
                })
                .map_err(|error| match error {
                    TrySendError::Full(_) => ServiceError::Busy,
                    TrySendError::Disconnected(_) => ServiceError::Closed,
                })?;
        }

        let result = output.recv_deadline(deadline).map_err(|error| {
            if error.is_timeout() {
                ServiceError::Timeout
            } else {
                ServiceError::Closed
            }
        })??;
        serde_json::from_value(result).map_err(|_| ServiceError::Protocol)
    }

    pub(crate) fn shutdown(&self) {
        let mut state = self.supervisor.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::mem::replace(&mut *state, SupervisorState::Closed);
        drop(state);
        if let SupervisorState::Running(supervisor) = previous {
            let _ = supervisor.stop.try_send(());
            let _ = supervisor.thread.join();
        }
    }
}

impl Drop for NodeService {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn worker_command(app: &AppHandle) -> Result<Command, ServiceError> {
    let runner = app
        .path()
        .resolve("raycast-runtime/ai-runner.cjs", BaseDirectory::Resource)
        .map_err(|_| ServiceError::Start)?;
    let node = std::env::current_exe()
        .map_err(|_| ServiceError::Start)?
        .with_file_name(format!("keyline-node{}", std::env::consts::EXE_SUFFIX));
    let mut command = Command::new(node);
    command
        .env_clear()
        .args(["--jitless", "--permission", "--max-old-space-size=128"])
        .arg(format!("--allow-fs-read={}", runner.display()))
        .arg(runner)
        .arg("--service");
    #[cfg(target_os = "windows")]
    {
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            command.env("SystemRoot", system_root);
        }
    }
    Ok(command)
}

impl Supervisor {
    fn start(command: Command) -> Result<Self, ServiceError> {
        let (jobs, pending) = bounded(QUEUE_SIZE);
        let (stop, stopping) = bounded(1);
        let thread = thread::Builder::new()
            .name("keyline-node-service".into())
            .spawn(move || supervise(command, pending, stopping))
            .map_err(|_| ServiceError::Start)?;
        Ok(Self { jobs, stop, thread })
    }
}

fn supervise(mut command: Command, jobs: Receiver<Job>, stop: Receiver<()>) {
    let mut worker: Option<Worker> = None;
    loop {
        let output = worker
            .as_ref()
            .map_or_else(never, |process| process.output.clone());
        select_biased! {
            recv(stop) -> _ => break,
            // An unsolicited message or EOF invalidates an idle worker.
            recv(output) -> _ => { worker.take(); }
            recv(jobs) -> job => {
                let Ok(mut job) = job else { break };
                let result = run_job(&mut worker, &mut command, &stop, &mut job);
                let stopped = matches!(result, Err(ServiceError::Closed));
                let _ = job.reply.send(result);
                if stopped {
                    break;
                }
            }
        }
    }
    drop(worker);
    for pending in jobs.try_iter() {
        let _ = pending.reply.send(Err(ServiceError::Closed));
    }
}

fn run_job(
    worker: &mut Option<Worker>,
    command: &mut Command,
    stop: &Receiver<()>,
    job: &mut Job,
) -> Result<Value, ServiceError> {
    if Instant::now() >= job.deadline {
        return Err(ServiceError::Timeout);
    }
    if let Some(process) = worker.as_mut() {
        if !matches!(process.child.try_wait(), Ok(None)) {
            worker.take();
        }
    }
    if worker.is_none() {
        *worker = Some(Worker::start(command)?);
    }
    let result = worker.as_ref().ok_or(ServiceError::Start)?.call(stop, job);
    if result.is_err() {
        worker.take();
    }
    result
}

struct Worker {
    child: Child,
    input: Option<Sender<Vec<u8>>>,
    output: Receiver<Result<Response, ServiceError>>,
    reader: Option<JoinHandle<()>>,
    writer: Option<JoinHandle<()>>,
}

impl Worker {
    fn start(command: &mut Command) -> Result<Self, ServiceError> {
        let child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| ServiceError::Start)?;
        let (input, frames) = bounded::<Vec<u8>>(1);
        let (replies, output) = bounded(2);
        let mut worker = Self {
            child,
            input: Some(input),
            output,
            reader: None,
            writer: None,
        };
        let stdout = worker.child.stdout.take().ok_or(ServiceError::Start)?;
        let mut stdin = worker.child.stdin.take().ok_or(ServiceError::Start)?;
        let writer_error = replies.clone();
        worker.writer = Some(
            thread::Builder::new()
                .name("keyline-node-write".into())
                .spawn(move || {
                    for frame in frames {
                        if stdin.write_all(&frame).is_err() {
                            let _ = writer_error.try_send(Err(ServiceError::Protocol));
                            break;
                        }
                    }
                })
                .map_err(|_| ServiceError::Start)?,
        );
        worker.reader = Some(
            thread::Builder::new()
                .name("keyline-node-read".into())
                .spawn(move || {
                    let mut reader = BufReader::new(stdout);
                    loop {
                        let response = read_response(&mut reader);
                        let invalid = response.is_err();
                        if replies.try_send(response).is_err() || invalid {
                            break;
                        }
                    }
                })
                .map_err(|_| ServiceError::Start)?,
        );
        Ok(worker)
    }

    fn call(&self, stop: &Receiver<()>, job: &mut Job) -> Result<Value, ServiceError> {
        let remaining = job.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(ServiceError::Timeout);
        }
        self.input
            .as_ref()
            .ok_or(ServiceError::Protocol)?
            .try_send(std::mem::take(&mut job.data))
            .map_err(|_| ServiceError::Protocol)?;

        let deadline = after(remaining);
        select_biased! {
            recv(stop) -> _ => Err(ServiceError::Closed),
            recv(deadline) -> _ => Err(ServiceError::Timeout),
            recv(self.output) -> message => {
                let response = message.map_err(|_| ServiceError::Protocol)??;
                if response.id != job.id {
                    return Err(ServiceError::Protocol);
                }
                Ok(response.result)
            }
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.input.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

fn read_response(reader: &mut impl BufRead) -> Result<Response, ServiceError> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_RESPONSE + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| ServiceError::Protocol)?;
    if bytes.len() > MAX_RESPONSE || bytes.last() != Some(&b'\n') {
        return Err(ServiceError::Protocol);
    }
    serde_json::from_slice(&bytes).map_err(|_| ServiceError::Protocol)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn fixture() -> Result<Command, ServiceError> {
        let mut command = Command::new("/bin/sh");
        command.args([
            "-c",
            r#"
            while IFS= read -r line; do
                case "$line" in
                    *'"input":"crash"'*) exit 3 ;;
                    *'"input":"stall"'*) continue ;;
                esac
                id=${line#*'"id":'}
                id=${id%%,*}
                printf '{"id":%s,"result":%s}\n' "$id" "$$"
            done
            "#,
        ]);
        Ok(command)
    }

    #[test]
    fn reuses_worker_and_recovers_after_crash_or_timeout() {
        let service = NodeService::default();
        let call = |input, timeout| service.call_with::<_, u32>(fixture, "test", &input, timeout);
        let normal_timeout = Duration::from_secs(5);
        let first = call("pid", normal_timeout).unwrap();
        assert_eq!(call("pid", normal_timeout), Ok(first));

        assert_eq!(call("crash", normal_timeout), Err(ServiceError::Protocol));
        let after_crash = call("pid", normal_timeout).unwrap();
        assert_ne!(after_crash, first);

        assert_eq!(
            call("stall", Duration::from_millis(100)),
            Err(ServiceError::Timeout)
        );
        let after_timeout = call("pid", normal_timeout).unwrap();
        assert_ne!(after_timeout, after_crash);

        service.shutdown();
        assert_eq!(call("pid", normal_timeout), Err(ServiceError::Closed));
    }
}
