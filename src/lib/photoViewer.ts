/**
 * v2.14.3 — Full-screen photo viewer that opens IN the app (no new tab).
 * window.open(photoSrc) was unreliable: photos are stored as data-URLs and
 * Chrome often leaves the new tab on about:blank for long data URLs. This
 * overlay renders the image directly — tap anywhere or press Esc to close,
 * right-click the image to save / copy.
 */
export function openPhotoViewer(src: string, label?: string): void {
  if (!src) return;
  const overlay = document.createElement("div");
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.93);" +
    "display:flex;flex-direction:column;align-items:center;justify-content:center;cursor:zoom-out;";
  const img = document.createElement("img");
  img.src = src;
  img.alt = label || "Photo";
  img.style.cssText =
    "max-width:96vw;max-height:86vh;object-fit:contain;border:1px solid #333;background:#fff;";
  const cap = document.createElement("div");
  cap.textContent =
    (label ? label + " — " : "") + "tap anywhere (or Esc) to close · right-click image to save / copy";
  cap.style.cssText =
    "color:#aaa;font:12px Arial,sans-serif;margin-top:12px;text-align:center;padding:0 16px;cursor:default;";
  overlay.appendChild(img);
  overlay.appendChild(cap);
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
  };
  overlay.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
}
