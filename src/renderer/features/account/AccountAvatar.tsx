import { accountInitial } from './accountDisplay';

/** Round avatar: the account image, else the first character of the name. */
export function AccountAvatar({ name, url, size }: { name: string; url: string | null; size: number }) {
  const style = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.45)) };
  if (url) {
    return <img src={url} alt="" aria-hidden="true" className="shrink-0 rounded-full object-cover" style={style} />;
  }
  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center rounded-full bg-[var(--accent)]/15 font-semibold text-[var(--accent)]"
      style={style}
    >
      {accountInitial(name)}
    </span>
  );
}
