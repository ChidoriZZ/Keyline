export function ExtensionIcon({ dataUrl }: { dataUrl?: string | null }) {
  if (dataUrl) return <img className="extension-artwork" src={dataUrl} alt="" draggable={false} />;

  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="m9 2 6.5 3.7v6.6L9 16l-6.5-3.7V5.7L9 2Z" />
      <path d="m2.8 5.9 6.2 3.6 6.2-3.6M9 9.5v6.1" />
    </svg>
  );
}
