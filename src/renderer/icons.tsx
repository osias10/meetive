import type { CSSProperties } from "react";

export type IconName =
  | "plus"
  | "mic"
  | "stop"
  | "folder"
  | "search"
  | "settings"
  | "shield"
  | "arrow"
  | "back"
  | "chevron"
  | "close"
  | "check"
  | "clock"
  | "file"
  | "download"
  | "upload"
  | "sparkles"
  | "edit"
  | "play"
  | "more"
  | "wifi"
  | "offline"
  | "refresh"
  | "trash"
  | "headphones"
  | "monitor"
  | "server"
  | "alert"
  | "lock"
  | "book"
  | "checklist"
  | "pause"
  | "external"
  | "copy"
  | "printer"
  | "history";
const paths: Record<IconName, string> = {
  plus: "M12 5v14M5 12h14",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8",
  stop: "M6 6h12v12H6Z",
  folder:
    "M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 1h18",
  search: "m21 21-4.5-4.5M19 10.5a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0Z",
  settings:
    "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM10 2h4l.7 3 2 .8 2.7-1.1 2 3.5-2.3 2V13l2.3 2-2 3.5-2.7-1.1-2 .8-.7 3.1h-4l-.7-3.1-2-.8-2.7 1.1-2-3.5L5 13v-2.8L2.7 8.2l2-3.5 2.7 1.1 2-.8L10 2Z",
  shield: "M12 3 3 7v6c0 5 9 9 9 9s9-4 9-9V7l-9-4Zm-4 9 3 3 5-6",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  back: "M19 12H5m6-6-6 6 6 6",
  chevron: "m9 5 7 7-7 7",
  close: "m6 6 12 12M18 6 6 18",
  check: "m5 12 4 4L19 6",
  clock: "M12 8v5l3 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z",
  file: "M14 2H5a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9l-7-7Zm0 0v7h7M7 13h10M7 17h7",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  upload: "M12 16V4m-5 5 5-5 5 5M4 16v5h16v-5",
  sparkles:
    "m12 3 2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3ZM21 2v4M19 4h4",
  edit: "m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15l-1 6 5-2",
  play: "m8 4 12 8-12 8V4Z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  wifi: "M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0m-11 4a6 6 0 0 1 8 0m-4 4h.01",
  offline:
    "m3 3 18 18M2 8a16 16 0 0 1 4-2m4-2a16 16 0 0 1 12 4M5 12a11 11 0 0 1 5-2m5 1 4 1m-11 4a6 6 0 0 1 8 0m-4 4h.01",
  refresh:
    "M20 7V2m0 5h-5M4 17v5m0-5h5M4.5 8a8 8 0 0 1 13-4L20 7M4 17l2.5 3a8 8 0 0 0 13-4",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7",
  headphones: "M3 14v-2a9 9 0 0 1 18 0v2M3 13h4v8H3v-8ZM17 13h4v8h-4v-8Z",
  monitor: "M3 3h18v14H3V3ZM12 17v4M8 21h8",
  server:
    "M3 3h18v7H3V3ZM3 14h18v7H3v-7ZM7 6.5h.01M7 17.5h.01M11 6.5h6M11 17.5h6",
  alert: "m12 3 10 18H2L12 3Zm0 6v5m0 3v.01",
  lock: "M6 10V7a6 6 0 0 1 12 0v3M4 10h16v12H4V10Zm8 5v3",
  book: "M12 5c-3-3-7-2-10-1v16c3-1 7-2 10 1 3-3 7-2 10-1V4c-3-1-7-2-10 1Zm0 0v16",
  checklist:
    "m3 6 1.5 1.5L7 4M10 6h11m-18 6 1.5 1.5L7 10m3 2h11m-18 6 1.5 1.5L7 16m3 2h11",
  pause: "M7 4v16M17 4v16",
  external: "M14 3h7v7m0-7L10 14M10 3H3v18h18v-7",
  copy: "M8 8h12v12H8V8Zm8 0V4H4v12h4",
  printer: "M6 9V3h12v6M6 18H4v-7h16v7h-2M6 14h12v7H6v-7Z",
  history: "M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5M12 7v5l3 2",
};

export function Icon({
  name,
  size = 18,
  className,
  style,
}: {
  name: IconName;
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={style}
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function BrandMark({ large = false }: { large?: boolean }) {
  return (
    <span className={`brand-mark${large ? " large" : ""}`} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
