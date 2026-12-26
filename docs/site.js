// Without this script the page keeps native audio and video controls and an open menu.
(() => {
  const menu = document.querySelector(".menu");
  const closeMenu = () => menu.setAttribute("aria-expanded", "false");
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
  const lines = [...player.querySelectorAll(".line")];
  const status = player.querySelector("[role=status]");
  // The sample is an excerpt, so times count from its place in the example meeting.
  const offset = Number(player.dataset.offset);
  const twoDigits = (value) => String(Math.floor(value)).padStart(2, "0");
  const formatTime = (seconds) => twoDigits((offset + seconds) / 60) + ":" + twoDigits((offset + seconds) % 60);

  function renderTime() {
    const seconds = seek.valueAsNumber;
    const active = lines.filter((line) => Number(line.dataset.time) <= seconds).pop();
    for (const line of lines) line.setAttribute("aria-current", line === active);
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
    seek.value = seconds;
    renderTime();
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
  for (const line of lines) {
    line.disabled = false;
    line.addEventListener("click", () => playAt(Number(line.dataset.time)));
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
  // The active quote can wrap. The list keeps the height of its tallest state, so the page does not move while it plays.
  const list = player.querySelector(".lines");
  function keepHeight() {
    list.style.minHeight = "";
    const heights = lines.map((active) => {
      for (const line of lines) line.setAttribute("aria-current", line === active);
      return list.getBoundingClientRect().height;
    });
    list.style.minHeight = Math.max(...heights) + "px";
    renderTime();
  }
  addEventListener("resize", keepHeight);
  keepHeight();
  audio.controls = false;
  player.querySelector(".transport").hidden = false;
})();

// The film's poster is the play button. Native controls appear once it starts.
(() => {
  const button = document.querySelector(".film-play");
  if (!button) return;
  const video = document.querySelector(".film video");
  const start = () => {
    button.hidden = true;
    video.controls = true;
    video.focus({ preventScroll: true });
    video.play().catch(() => {});
  };
  video.controls = false;
  button.hidden = false;
  button.addEventListener("click", start);
  document.querySelector(".film-link").addEventListener("click", start);
})();

// Downloads for the visitor's system stand out. The others stay available.
(() => {
  const { userAgent, platform } = navigator;
  const system = /^Mac/.test(platform) ? "mac" : /^Linux/.test(platform) && !/Android/.test(userAgent) ? "linux" : "none";
  for (const button of document.querySelectorAll(`[data-os="${system}"] .btn`)) button.classList.remove("btn-ghost");
})();

(() => {
  const canCopy = navigator.clipboard && window.isSecureContext;
  for (const button of document.querySelectorAll("[data-copy-target]")) {
    const source = document.getElementById(button.dataset.copyTarget);
    const status = document.getElementById(button.dataset.copyStatus);
    const link = source instanceof HTMLLinkElement;
    const canShare = link && navigator.share;
    if (!canCopy && !canShare) continue;
    // Comment lines are dropped: zsh does not accept pasted "#" lines by default.
    const content = link ? source.href : source.textContent
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("#"))
      .join("\n") + "\n";
    let timer;
    button.hidden = false;
    button.addEventListener("click", async () => {
      clearTimeout(timer);
      try {
        if (canShare) {
          await navigator.share({ title: document.title, url: content });
          return;
        }
        await navigator.clipboard.writeText(content);
        status.textContent = button.dataset.copied;
      } catch (error) {
        if (error.name === "AbortError") return;
        status.textContent = link ? `${button.dataset.failed}: ${content}` : button.dataset.failed;
        if (link) return;
      }
      timer = setTimeout(() => { status.textContent = ""; }, 3000);
    });
  }
})();
