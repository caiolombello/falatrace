// Keep native audio, navigation and the full gallery available without JS.
(() => {
  const menu = document.querySelector(".menu");
  const closeMenu = () => menu.setAttribute("aria-expanded", "false");
  menu.hidden = false;
  menu.addEventListener("click", () => {
    menu.setAttribute("aria-expanded", menu.getAttribute("aria-expanded") !== "true");
  });
  document.addEventListener("click", (event) => {
    if (!menu.contains(event.target)) closeMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
      closeMenu();
      menu.focus();
    }
  });

  const views = document.querySelector(".views");
  const shots = document.querySelectorAll(".shot");
  function showView(index) {
    shots.forEach((shot, i) => {
      shot.hidden = index !== i;
      views.children[i].setAttribute("aria-pressed", index === i);
    });
  }
  views.querySelectorAll("button").forEach((button, index) => {
    button.addEventListener("click", () => showView(index));
  });
  showView(0);
  views.hidden = false;
})();

// Only one of the voice sample and the film plays at a time.
document.addEventListener("play", (event) => {
  for (const media of document.querySelectorAll("audio, video")) {
    if (media !== event.target) media.pause();
  }
}, true);

(() => {
  const player = document.querySelector(".player");
  const audio = player.querySelector("audio");
  const play = player.querySelector(".play");
  const label = play.getAttribute("aria-label");
  const seek = player.querySelector("input");
  const time = player.querySelector(".time");
  const quotes = [...player.querySelectorAll("[data-time]")];
  const status = player.querySelector("[role=status]");
  const formatTime = (seconds) => "00:" + String(Math.floor(seconds)).padStart(2, "0");

  function renderTime() {
    const seconds = seek.valueAsNumber;
    const active = quotes.filter((quote) => Number(quote.dataset.time) <= seconds).pop();
    for (const quote of quotes) quote.hidden = quote !== active;
    seek.parentElement.style.setProperty("--progress", (100 * seconds / seek.max) + "%");
    time.textContent = formatTime(seconds);
    seek.setAttribute("aria-valuetext", time.textContent);
  }
  function renderState() {
    play.classList.toggle("playing", !audio.paused);
    play.setAttribute("aria-label", audio.paused ? label : play.dataset.pause);
  }

  async function playAt(seconds) {
    status.textContent = "";
    if (audio.error) audio.load();
    audio.currentTime = seconds;
    try {
      await audio.play();
    } catch (error) {
      if (error.name !== "AbortError") status.textContent = status.dataset.error;
    }
  }
  play.addEventListener("click", () => {
    if (audio.paused) playAt(audio.ended ? 0 : seek.valueAsNumber);
    else audio.pause();
  });
  // Each line in the expanded transcript jumps to its source in the sample.
  const transcript = document.querySelector(".transcript p");
  transcript.replaceChildren();
  for (const quote of quotes) {
    const button = document.createElement("button");
    const stamp = document.createElement("time");
    const start = Number(quote.dataset.time);
    stamp.dateTime = `PT${start}S`;
    stamp.textContent = formatTime(start);
    button.type = "button";
    button.append(stamp, quote.textContent);
    button.addEventListener("click", () => playAt(start));
    transcript.append(button);
  }
  seek.addEventListener("input", () => {
    audio.currentTime = seek.valueAsNumber;
    renderTime();
  });
  audio.addEventListener("timeupdate", () => {
    seek.value = audio.currentTime;
    renderTime();
  });
  audio.addEventListener("play", renderState);
  audio.addEventListener("pause", renderState);
  audio.addEventListener("error", () => {
    audio.pause();
    status.textContent = status.dataset.error;
    renderState();
  });
  renderTime();
  audio.controls = false;
  player.querySelector(".transport").hidden = false;
})();

(() => {
  if (!navigator.clipboard || !window.isSecureContext) return;
  for (const button of document.querySelectorAll("[data-copy-target]")) {
    const source = document.getElementById(button.dataset.copyTarget);
    const status = document.getElementById(button.dataset.copyStatus);
    if (!source || !status) continue;
    // Comment lines are dropped: zsh does not accept pasted "#" lines by default.
    const link = source instanceof HTMLLinkElement;
    const content = link ? source.href : source.textContent
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("#"))
      .join("\n") + "\n";
    let timer;
    button.hidden = false;
    button.addEventListener("click", async () => {
      clearTimeout(timer);
      try {
        await navigator.clipboard.writeText(content);
        status.textContent = button.dataset.copied;
      } catch {
        status.textContent = link ? `${button.dataset.failed} — ${content}` : button.dataset.failed;
        if (link) return;
      }
      timer = setTimeout(() => { status.textContent = ""; }, 3000);
    });
  }
})();
