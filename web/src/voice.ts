// Voice in and out with the browser's built-in speech APIs (Chrome, Edge, Safari).

type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((e: any) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: any) => void) | null;
};

export function speechInputSupported(): boolean {
  return typeof window !== "undefined" && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

export function listen(opts: { lang: string; onInterim: (t: string) => void; onFinal: (t: string) => void; onEnd: () => void; onError: (m: string) => void }): () => void {
  const Ctor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  const rec: Recognition = new Ctor();
  rec.lang = opts.lang;
  rec.interimResults = true;
  rec.continuous = false;
  let final = "";
  rec.onresult = (e: any) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) final += r[0].transcript;
      else interim += r[0].transcript;
    }
    opts.onInterim((final + interim).trim());
  };
  rec.onerror = (e: any) => opts.onError(e?.error === "not-allowed" ? "Microphone permission was denied." : `Voice input error: ${e?.error ?? "unknown"}`);
  rec.onend = () => {
    if (final.trim()) opts.onFinal(final.trim());
    opts.onEnd();
  };
  rec.start();
  return () => rec.stop();
}

function plain(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, "")
    .replace(/[*_`#>]/g, "")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/₹/g, "rupees ")
    .replace(/\s+/g, " ")
    .trim();
}

export function speak(text: string, lang: string) {
  if (!("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(plain(text));
  u.lang = lang;
  const voice = window.speechSynthesis.getVoices().find((v) => v.lang === lang) ?? window.speechSynthesis.getVoices().find((v) => v.lang.startsWith(lang.slice(0, 2)));
  if (voice) u.voice = voice;
  u.rate = 1.05;
  window.speechSynthesis.speak(u);
}

export function stopSpeaking() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
}
