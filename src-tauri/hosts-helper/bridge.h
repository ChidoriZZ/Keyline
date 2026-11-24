#ifndef KEYLINE_HOSTS_WRITER_BRIDGE_H
#define KEYLINE_HOSTS_WRITER_BRIDGE_H

// The caller owns the returned UTF-8 JSON string and releases it with free().
char *keyline_hosts_writer(const char *request_json, const char *host_bundle_id);

#endif
