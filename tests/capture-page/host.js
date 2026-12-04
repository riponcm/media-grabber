// Test host page for tests/capture-run.mjs (not shipped): embeds the player
// from another site and mirrors its progress into window.__state.
const params = new URLSearchParams(location.search);
document.getElementById("player").src = `${params.get("frame")}/player.html?case=${params.get("case")}`;
window.__state = { done: false, streams: [], errors: [], appended: 0 };
window.addEventListener("message", (e) => {
  if (e.data && e.data.capturePlayerState) window.__state = e.data.capturePlayerState;
});
