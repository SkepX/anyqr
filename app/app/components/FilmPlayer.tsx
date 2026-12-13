"use client";
import { useRef, useState } from "react";

/** The three-minute product film, shown at full width with its poster and a
 *  play button. Nothing downloads until it is played. */
export function FilmPlayer() {
  const video = useRef<HTMLVideoElement>(null);
  const [started, setStarted] = useState(false);

  const play = () => {
    setStarted(true);
    void video.current?.play().catch(() => {});
  };

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-[color:var(--border)] bg-[color:var(--surface)] shadow-[6px_6px_0_0_var(--border)]">
      <video
        ref={video}
        src="/film/anyqr-demo.mp4"
        poster="/film/anyqr-demo-poster.jpg"
        preload="none"
        playsInline
        controls={started}
        className="absolute inset-0 h-full w-full"
      />
      {!started && (
        <button
          type="button"
          onClick={play}
          aria-label="Play the anyqr film, 3 minutes"
          className="group absolute inset-0 flex cursor-pointer items-center justify-center bg-black/[0.02] transition-colors duration-200 hover:bg-black/[0.06]"
        >
          <span className="flex h-20 w-20 items-center justify-center rounded-full border border-[color:var(--border)] bg-[color:var(--accent)] shadow-[4px_4px_0_0_var(--border)] transition-transform duration-200 ease-out group-hover:scale-105 sm:h-28 sm:w-28">
            <svg viewBox="0 0 24 24" aria-hidden className="ml-1 h-8 w-8 sm:h-11 sm:w-11">
              <path d="M7 4.5v15l12.5-7.5z" fill="var(--accent-ink)" />
            </svg>
          </span>
          <span className="absolute bottom-4 left-4 rounded-full border border-[color:var(--border)] bg-[color:var(--surface)] px-3 py-1 text-xs font-medium sm:bottom-6 sm:left-6 sm:text-sm">
            Watch the film · 3 min
          </span>
        </button>
      )}
    </div>
  );
}
