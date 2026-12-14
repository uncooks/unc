import type { ComponentProps } from "react";

export function GithubIcon(props: ComponentProps<"svg">) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      <path d="M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.1.77-.24.77-.54v-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.69.08-.69 1.13.08 1.72 1.16 1.72 1.16 1 1.72 2.63 1.23 3.27.94.1-.73.39-1.23.71-1.51-2.5-.29-5.12-1.25-5.12-5.56 0-1.23.44-2.23 1.16-3.02-.12-.28-.5-1.43.11-2.98 0 0 .95-.3 3.09 1.15a10.77 10.77 0 0 1 5.62 0c2.15-1.45 3.1-1.15 3.1-1.15.61 1.55.23 2.7.11 2.98.72.79 1.16 1.79 1.16 3.02 0 4.32-2.62 5.27-5.13 5.55.4.35.76 1.03.76 2.08v3.11c0 .3.2.65.77.54A11.25 11.25 0 0 0 12 .75Z" />
    </svg>
  );
}

/**
 * The GitLab tanuki. Brand fills by default; `mono` draws every part in
 * `currentColor`, for chrome that tints icons by state (the source rail).
 */
export function GitlabIcon({ mono = false, ...props }: ComponentProps<"svg"> & { mono?: boolean }) {
  const fill = (brand: string) => (mono ? "currentColor" : brand);
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...props}>
      <path fill={fill("#E24329")} d="m12 22 4.4-13.5H7.6L12 22Z" />
      <path fill={fill("#FC6D26")} d="m12 22-8-13.5h3.6L12 22Zm0 0 8-13.5h-3.6L12 22Z" />
      <path
        fill={fill("#FCA326")}
        d="M4 8.5 1.5 16a1 1 0 0 0 .36 1.1L12 22 4 8.5Zm16 0 2.5 7.5a1 1 0 0 1-.36 1.1L12 22l8-13.5Z"
      />
      <path
        fill={fill("#E24329")}
        d="M4 8.5 6.1 2a.5.5 0 0 1 .95 0L9.2 8.5H4Zm16 0L17.9 2a.5.5 0 0 0-.95 0L14.8 8.5H20Z"
      />
    </svg>
  );
}

/** {@link GitlabIcon} in `currentColor`, for icon slots that take no props. */
export function GitlabMonoIcon(props: ComponentProps<"svg">) {
  return <GitlabIcon mono {...props} />;
}
