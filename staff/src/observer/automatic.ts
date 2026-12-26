import jsQR from 'jsqr';
import { useEffect, useRef } from 'react';

// A detector samples the preview only. readScan checks the actual still separately.
export function detector() {
  let last = '', candidate = '', count = 0;
  return (value: string, captured = false) => {
    if (captured) last = value;
    count = value === candidate ? count + 1 : 1;
    candidate = value;
    if (!value || last === value || count < 2) return false;
    last = value;
    return true;
  };
}

export function useAutomatic(video: HTMLVideoElement | null, enabled: boolean, captured: string | undefined, take: (token: string) => void) {
  const detect = useRef(detector());
  useEffect(() => { if (captured) detect.current(captured, true); }, [captured]);
  const callback = useRef(take);
  callback.current = take;
  useEffect(() => {
    if (!video || !enabled) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    const timer = window.setInterval(() => {
      if (document.hidden || video.readyState < 2 || !video.videoWidth ||
          document.querySelector('dialog[open],details.pop[open]')) return;
      const scale = Math.min(1, 1024 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const token = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' })?.data ?? '';
      if (detect.current(token)) callback.current(token);
    }, 450);
    return () => window.clearInterval(timer);
  }, [enabled, video]);
}
