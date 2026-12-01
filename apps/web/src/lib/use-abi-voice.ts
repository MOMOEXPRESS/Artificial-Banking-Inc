"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Fetcher = (p: string, init?: RequestInit) => Promise<Response>;
type Phase = "off" | "connecting" | "listening" | "thinking" | "speaking";
type Options = {
  gFetch: Fetcher;
  enabled: boolean;
  onRequest: (text: string) => Promise<string | null>;
  onError: (message: string) => void;
};

/** Browser media is never saved locally. Every business tool goes through the scoped API. */
export function useAbiVoice(options: Options) {
  const [phase, setPhase] = useState<Phase>("off");
  const [microphone, setMicrophone] = useState(false);
  const [sound, setSound] = useState(true);
  const [transcript, setTranscript] = useState("");
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  const callbacks = useRef(options);
  callbacks.current = options;
  const visual = useRef<HTMLDivElement>(null);
  const resources = useRef<{
    peer?: RTCPeerConnection;
    stream?: MediaStream;
    channel?: RTCDataChannel;
    audio?: HTMLAudioElement;
    context?: AudioContext;
    timer?: ReturnType<typeof setTimeout>;
    connectTimer?: ReturnType<typeof setTimeout>;
    frame?: number;
    controller?: AbortController;
  }>({});
  const alive = useRef(true);
  const generation = useRef(0);
  const starting = useRef(false);
  const currentPhase = useRef<Phase>("off");
  const soundRef = useRef(true);
  const microphoneRef = useRef(false);
  const changePhase = useCallback((value: Phase) => {
    currentPhase.current = value;
    if (alive.current) setPhase(value);
  }, []);
  const stop = useCallback(() => {
    generation.current++;
    starting.current = false;
    const r = resources.current;
    resources.current = {};
    r.controller?.abort();
    r.channel?.close();
    r.stream?.getTracks().forEach((t) => t.stop());
    r.peer?.getReceivers().forEach((receiver) => receiver.track?.stop());
    r.peer?.close();
    if (r.audio) {
      r.audio.pause();
      r.audio.srcObject = null;
      r.audio.remove();
    }
    void r.context?.close().catch(() => {});
    clearTimeout(r.timer);
    clearTimeout(r.connectTimer);
    if (r.frame) cancelAnimationFrame(r.frame);
    microphoneRef.current = false;
    visual.current?.style.setProperty("--abi-voice-energy", "0");
    if (alive.current) {
      setMicrophone(false);
      setTranscript("");
      setPlaybackBlocked(false);
    }
    changePhase("off");
  }, [changePhase]);

  useEffect(() => {
    alive.current = true;
    const hidden = () => {
      if (document.hidden) stop();
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      alive.current = false;
      stop();
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [stop]);
  useEffect(() => {
    if (!options.enabled) stop();
  }, [options.enabled, stop]);

  const start = useCallback(async () => {
    if (starting.current || resources.current.peer || !callbacks.current.enabled) return;
    if (
      !window.isSecureContext ||
      !navigator.mediaDevices?.getUserMedia ||
      !window.RTCPeerConnection
    ) {
      callbacks.current.onError(
        "Voice needs a secure browser with microphone support. You can continue typing.",
      );
      return;
    }
    const id = ++generation.current;
    const valid = () => alive.current && generation.current === id;
    starting.current = true;
    changePhase("connecting");
    setTranscript("");
    const controller = new AbortController();
    resources.current.controller = controller;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (!valid()) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const peer = new RTCPeerConnection();
      const channel = peer.createDataChannel("oai-events");
      const audio = document.createElement("audio");
      audio.autoplay = true;
      audio.setAttribute("playsinline", "");
      audio.muted = !soundRef.current;
      audio.hidden = true;
      document.body.appendChild(audio);
      Object.assign(resources.current, { peer, stream, channel, audio });
      resources.current.connectTimer = setTimeout(() => {
        if (valid() && starting.current) {
          stop();
          callbacks.current.onError(
            "Voice took too long to connect. Please try again or continue typing.",
          );
        }
      }, 20_000);
      stream.getAudioTracks().forEach((track) => peer.addTrack(track, stream));
      const send = (event: unknown) => {
        if (valid() && channel.readyState === "open") channel.send(JSON.stringify(event));
      };
      const handled = new Set<string>();
      let toolQueue: Promise<unknown> = Promise.resolve();
      let responseActive = false;
      let pendingReply = false;
      let userSpeaking = false;
      const requestReply = () => {
        if (!pendingReply || responseActive || userSpeaking || !valid()) return;
        pendingReply = false;
        responseActive = true;
        send({ type: "response.create" });
      };
      const analyse = (context: AudioContext, source: MediaStream) => {
        const analyser = context.createAnalyser();
        analyser.fftSize = 256;
        context.createMediaStreamSource(source).connect(analyser);
        return analyser;
      };
      let output: AnalyserNode | undefined;
      try {
        const context = new AudioContext();
        resources.current.context = context;
        await context.resume();
        const input = analyse(context, stream);
        const data = new Uint8Array(256);
        const tick = () => {
          if (!valid()) return;
          const meter =
            currentPhase.current === "speaking" && soundRef.current
              ? output
              : microphoneRef.current
                ? input
                : undefined;
          let energy = 0;
          if (meter) {
            meter.getByteTimeDomainData(data);
            energy = Math.min(
              1,
              Math.sqrt(data.reduce((n, v) => n + ((v - 128) / 128) ** 2, 0) / data.length) * 5,
            );
          }
          visual.current?.style.setProperty("--abi-voice-energy", energy.toFixed(3));
          resources.current.frame = requestAnimationFrame(tick);
        };
        tick();
      } catch {
        /* Audio metering is optional; the WebRTC media connection remains usable. */
      }
      peer.ontrack = (event) => {
        if (!valid()) return;
        const remote = event.streams[0] ?? new MediaStream([event.track]);
        audio.srcObject = remote;
        if (resources.current.context) output = analyse(resources.current.context, remote);
        void audio.play().catch(() => {
          if (valid()) setPlaybackBlocked(true);
        });
      };
      channel.onopen = () => {
        if (!valid()) return;
        starting.current = false;
        clearTimeout(resources.current.connectTimer);
        microphoneRef.current = true;
        setMicrophone(true);
        changePhase("listening");
      };
      peer.onconnectionstatechange = () => {
        if (valid() && ["failed", "disconnected"].includes(peer.connectionState)) {
          stop();
          callbacks.current.onError(
            "The voice connection ended. Tap the microphone to reconnect; your conversation is saved.",
          );
        }
      };
      channel.onerror = () => {
        if (valid()) {
          stop();
          callbacks.current.onError("Voice disconnected. You can reconnect or continue typing.");
        }
      };
      channel.onclose = () => {
        if (valid()) {
          stop();
          callbacks.current.onError("The voice session ended. Tap the microphone to reconnect.");
        }
      };
      channel.onmessage = async (message) => {
        if (!valid() || typeof message.data !== "string" || message.data.length > 200_000) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(message.data);
        } catch {
          return;
        }
        if (event.type === "input_audio_buffer.speech_started") {
          userSpeaking = true;
          changePhase("listening");
          setTranscript("");
        }
        if (event.type === "input_audio_buffer.speech_stopped") {
          userSpeaking = false;
          changePhase("thinking");
        }
        if (event.type === "response.created") responseActive = true;
        if (
          event.type === "conversation.item.input_audio_transcription.delta" &&
          typeof event.delta === "string"
        )
          setTranscript((t) => (t + event.delta).slice(0, 4000));
        if (
          event.type === "conversation.item.input_audio_transcription.completed" &&
          typeof event.transcript === "string"
        )
          setTranscript(event.transcript.slice(0, 4000));
        if (event.type === "output_audio_buffer.started") changePhase("speaking");
        if (
          event.type === "output_audio_buffer.stopped" ||
          event.type === "output_audio_buffer.cleared"
        )
          changePhase("listening");
        if (event.type === "error") {
          const code = (event.error as { code?: string } | undefined)?.code;
          if (
            code === "conversation_already_has_active_response" ||
            code === "response_already_in_progress"
          ) {
            responseActive = true;
            pendingReply = true;
            return;
          }
          stop();
          callbacks.current.onError(
            "Voice encountered a provider error. Your saved conversation is available; reconnect or continue typing.",
          );
          return;
        }
        if (event.type !== "response.done") return;
        responseActive = false;
        const response = event.response as
          | {
              status?: string;
              output?: { type?: string; name?: string; call_id?: string; arguments?: string }[];
            }
          | undefined;
        if (response?.status === "failed") {
          stop();
          callbacks.current.onError(
            "Voice could not answer. Check the provider’s usage limits or continue typing.",
          );
          return;
        }
        const calls = response?.output?.filter((item) => item.type === "function_call") ?? [];
        for (const call of calls) {
          if (!valid() || !call.call_id || handled.has(call.call_id)) continue;
          handled.add(call.call_id);
          if (handled.size > 100) {
            stop();
            return;
          }
          let answer: string | null = null;
          try {
            const args = JSON.parse(call.arguments ?? "{}");
            if (
              call.name !== "ask_abi" ||
              typeof args.request !== "string" ||
              !args.request.trim() ||
              args.request.length > 4000
            )
              throw Error("Invalid request");
            changePhase("thinking");
            const queued = toolQueue.then(() =>
              valid() ? callbacks.current.onRequest(args.request) : null,
            );
            toolQueue = queued.catch(() => null);
            answer = await queued;
          } catch {
            /* Failed tool results never imply a successful search or payment. */
          }
          if (!valid()) return;
          send({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: call.call_id,
              output: JSON.stringify(
                answer
                  ? { answer }
                  : {
                      error:
                        "ABI could not confirm the result. Ask the user to retry in the typed conversation. Do not claim completion.",
                    },
              ),
            },
          });
          pendingReply = true;
        }
        requestReply();
      };
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const result = await callbacks.current.gFetch("/v1/guardian/chat/voice/session", {
        method: "POST",
        body: JSON.stringify({ sdp: offer.sdp }),
        signal: controller.signal,
      });
      const body = await result.json();
      if (!valid()) return;
      if (!result.ok || typeof body.sdp !== "string")
        throw Error(body.error?.message ?? "Voice could not connect. Please try again.");
      await peer.setRemoteDescription({ type: "answer", sdp: body.sdp });
      if (!valid()) return;
      resources.current.timer = setTimeout(() => {
        stop();
        callbacks.current.onError(
          "This voice session has ended. Tap the microphone to start another.",
        );
      }, 5 * 60_000);
    } catch (e) {
      if (!valid()) return;
      stop();
      const denied =
        e instanceof DOMException && ["NotAllowedError", "PermissionDeniedError"].includes(e.name);
      callbacks.current.onError(
        denied
          ? "Microphone permission was denied. Allow it in your browser’s site settings, or continue typing."
          : e instanceof Error
            ? e.message
            : "Voice could not connect. You can continue typing.",
      );
    }
  }, [changePhase, stop]);

  function toggleMicrophone() {
    if (!resources.current.peer) {
      void start();
      return;
    }
    microphoneRef.current = !microphoneRef.current;
    resources.current.stream?.getAudioTracks().forEach((t) => {
      t.enabled = microphoneRef.current;
    });
    setMicrophone(microphoneRef.current);
  }
  function toggleSound() {
    const audio = resources.current.audio;
    if (playbackBlocked && audio) {
      audio.muted = false;
      soundRef.current = true;
      setSound(true);
      void audio
        .play()
        .then(() => setPlaybackBlocked(false))
        .catch(() =>
          callbacks.current.onError(
            "Audio playback is blocked. Check your browser’s sound permission.",
          ),
        );
      return;
    }
    soundRef.current = !soundRef.current;
    setSound(soundRef.current);
    if (audio) audio.muted = !soundRef.current;
  }
  return {
    phase,
    microphone,
    sound,
    transcript,
    playbackBlocked,
    visual,
    start,
    stop,
    toggleMicrophone,
    toggleSound,
  };
}
