const JANUS_WS = import.meta.env.VITE_JANUS_WS || "ws://localhost:8188";

function getJanus() {
  const Janus = window.Janus;
  if (!Janus) {
    throw new Error("janus.js не загружен");
  }
  return Janus;
}

/** Нормализует SIP registrar: sip:host:port */
export function buildProxy(server) {
  let s = String(server || "").trim();
  if (!s) return "";
  if (!s.startsWith("sip:") && !s.startsWith("sips:")) {
    s = `sip:${s}`;
  }
  const withoutScheme = s.replace(/^sips?:/, "");
  if (!withoutScheme.includes(":")) {
    const scheme = s.startsWith("sips:") ? "sips" : "sip";
    s = `${scheme}:${withoutScheme}:5060`;
  }
  return s;
}

/** Собирает SIP identity: sip:user@host */
export function buildSipUsername(username, server) {
  const u = String(username || "").trim();
  if (!u) return "";
  if (u.startsWith("sip:") || u.startsWith("sips:")) {
    return u;
  }
  const proxy = buildProxy(server);
  const hostport = proxy.replace(/^sips?:/, "");
  const host = hostport.split(":")[0];
  return `sip:${u}@${host}`;
}

/** Номер или SIP URI → полный URI для INVITE */
export function buildCallUri(numberOrUri, server) {
  const raw = String(numberOrUri || "").trim();
  if (!raw) return "";
  if (raw.startsWith("sip:") || raw.startsWith("sips:")) {
    return raw;
  }
  const proxy = buildProxy(server);
  const host = proxy.replace(/^sips?:/, "").split(":")[0];
  return `sip:${raw}@${host}`;
}

/**
 * @typedef {object} SipSessionCallbacks
 * @property {(line: string) => void} [onLog]
 * @property {(status: string, detail?: string) => void} [onStatus]
 * @property {(state: string, detail?: string) => void} [onCallState]
 * @property {(stream: MediaStream | null) => void} [onRemoteStream]
 * @property {(err: Error) => void} [onError]
 */

/**
 * Подключается к Janus SIP plugin и делает REGISTER.
 * API: destroy / call / hangup / accept / decline / setMute.
 *
 * @param {{ server: string, username: string, password: string, displayName?: string }} sip
 * @param {SipSessionCallbacks} callbacks
 */
export function startSipRegistration(sip, callbacks = {}) {
  const Janus = getJanus();
  const log = (line) => callbacks.onLog?.(line);
  const setStatus = (status, detail) => callbacks.onStatus?.(status, detail);
  const setCallState = (state, detail) => callbacks.onCallState?.(state, detail);

  let janus = null;
  let sipcall = null;
  let destroyed = false;
  let muted = false;
  /** Идёт набор/входящий/разговор; false сразу при hangup/decline */
  let callActive = false;
  /** @type {'idle' | 'outgoing' | 'incoming' | 'incall'} */
  let phase = "idle";
  /** @type {{ jsep: object | null, offerless: boolean, doAudio: boolean, caller: string } | null} */
  let pendingIncoming = null;
  /** @type {MediaStream | null} */
  let remoteStream = null;

  const proxy = buildProxy(sip.server);
  const username = buildSipUsername(sip.username, sip.server);
  const authuser = String(sip.username || "")
    .trim()
    .replace(/^sips?:/, "")
    .split("@")[0];

  function clearRemote() {
    remoteStream = null;
    callbacks.onRemoteStream?.(null);
  }

  function resetCall() {
    callActive = false;
    phase = "idle";
    pendingIncoming = null;
    muted = false;
    clearRemote();
    setCallState("idle");
  }

  function doHangupLocal() {
    const wasActive = callActive;
    const wasPhase = phase;
    resetCall();
    if (!wasActive) return;

    try {
      if (wasPhase === "incoming") {
        sipcall?.send({ message: { request: "decline" } });
      } else {
        sipcall?.send({ message: { request: "hangup" } });
      }
    } catch {
      /* ignore */
    }
    try {
      sipcall?.hangup();
    } catch {
      /* ignore */
    }
  }

  const destroy = () => {
    destroyed = true;
    callActive = false;
    phase = "idle";
    pendingIncoming = null;
    clearRemote();
    try {
      sipcall?.send({ message: { request: "hangup" } });
      sipcall?.hangup();
    } catch {
      /* ignore */
    }
    try {
      if (sipcall) {
        sipcall.send({ message: { request: "unregister" } });
        sipcall.detach();
      }
    } catch {
      /* ignore */
    }
    try {
      janus?.destroy();
    } catch {
      /* ignore */
    }
    sipcall = null;
    janus = null;
    setStatus("offline");
    setCallState("idle");
  };

  const call = (numberOrUri) => {
    if (!sipcall) {
      callbacks.onError?.(new Error("Нет SIP-сессии"));
      return;
    }
    if (callActive) {
      callbacks.onError?.(new Error("Уже есть активный звонок"));
      return;
    }
    const uri = buildCallUri(numberOrUri, sip.server);
    if (!uri) {
      callbacks.onError?.(new Error("Укажите номер"));
      return;
    }

    callActive = true;
    phase = "outgoing";
    muted = false;
    setCallState("dialing", uri);
    log(`INVITE ${uri}`);
    clearRemote();

    sipcall.doAudio = true;
    sipcall.doVideo = false;

    sipcall.createOffer({
      tracks: [{ type: "audio", capture: true, recv: true }],
      success(jsep) {
        if (destroyed || !callActive || phase !== "outgoing") {
          log("createOffer OK, но звонок уже сброшен — игнорируем");
          return;
        }
        sipcall.send({
          message: {
            request: "call",
            uri,
            autoaccept_reinvites: false,
          },
          jsep,
        });
      },
      error(err) {
        const message = typeof err === "string" ? err : err?.message || String(err);
        if (destroyed || !callActive) {
          log(`createOffer error (игнор после hangup): ${message}`);
          return;
        }
        log(`createOffer error: ${message}`);
        resetCall();
        callbacks.onError?.(new Error(message));
      },
    });
  };

  const accept = () => {
    if (!sipcall || phase !== "incoming" || !pendingIncoming) {
      callbacks.onError?.(new Error("Нет входящего звонка"));
      return;
    }

    const { jsep, offerless, doAudio, caller } = pendingIncoming;
    log(`Accept incoming from ${caller}`);
    setCallState("connecting", caller);

    const tracks = [];
    if (doAudio) {
      tracks.push({ type: "audio", capture: true, recv: true });
    }

    const action = offerless ? sipcall.createOffer : sipcall.createAnswer;
    /** @type {Record<string, unknown>} */
    const webrtcOpts = {
      tracks,
      success(answerJsep) {
        if (destroyed || phase !== "incoming") {
          log("accept SDP OK, но звонок уже сброшен");
          return;
        }
        sipcall.doAudio = doAudio;
        sipcall.doVideo = false;
        phase = "incall";
        pendingIncoming = null;
        setCallState("in-call", caller);
        sipcall.send({
          message: {
            request: "accept",
            autoaccept_reinvites: false,
          },
          jsep: answerJsep,
        });
      },
      error(err) {
        const message = typeof err === "string" ? err : err?.message || String(err);
        log(`accept WebRTC error: ${message}`);
        try {
          sipcall.send({ message: { request: "decline", code: 480 } });
        } catch {
          /* ignore */
        }
        resetCall();
        callbacks.onError?.(new Error(message));
      },
    };
    if (!offerless && jsep) {
      webrtcOpts.jsep = jsep;
    }
    action.call(sipcall, webrtcOpts);
  };

  const decline = () => {
    if (phase !== "incoming") {
      hangup();
      return;
    }
    log("Decline incoming");
    try {
      sipcall?.send({ message: { request: "decline" } });
    } catch {
      /* ignore */
    }
    try {
      sipcall?.hangup();
    } catch {
      /* ignore */
    }
    resetCall();
  };

  const hangup = () => {
    log("Hangup");
    doHangupLocal();
  };

  const setMute = (nextMuted) => {
    if (!sipcall) return;
    muted = Boolean(nextMuted);
    try {
      if (muted) sipcall.muteAudio();
      else sipcall.unmuteAudio();
      log(muted ? "Mute on" : "Mute off");
    } catch (err) {
      log(`Mute error: ${err}`);
    }
  };

  setStatus("connecting");
  setCallState("idle");
  log(`Janus WS: ${JANUS_WS}`);
  log(`REGISTER ${username} → ${proxy}`);

  Janus.init({
    debug: false,
    callback() {
      if (destroyed) return;

      janus = new Janus({
        server: JANUS_WS,
        success() {
          if (destroyed) {
            janus.destroy();
            return;
          }
          setStatus("attaching");
          log("Janus session OK, attach SIP plugin…");

          janus.attach({
            plugin: "janus.plugin.sip",
            success(pluginHandle) {
              if (destroyed) {
                pluginHandle.detach();
                return;
              }
              sipcall = pluginHandle;
              setStatus("registering");
              log(`SIP handle ${pluginHandle.getId()}, sending register…`);

              const register = {
                request: "register",
                username,
                authuser,
                secret: sip.password,
                proxy,
              };
              if (sip.displayName) {
                register.display_name = sip.displayName;
              }
              sipcall.send({ message: register });
            },
            error(err) {
              const message = typeof err === "string" ? err : err?.message || String(err);
              log(`SIP attach error: ${message}`);
              callbacks.onError?.(new Error(message));
              setStatus("error", message);
            },
            onmessage(msg, jsep) {
              log(`SIP event: ${JSON.stringify(msg)}`);
              const error = msg?.error || msg?.error_code;
              if (error) {
                const detail = msg.error || `code ${msg.error_code}`;
                if (callActive) {
                  resetCall();
                  callbacks.onError?.(new Error(detail));
                } else {
                  setStatus("error", detail);
                  callbacks.onError?.(new Error(detail));
                }
                return;
              }
              const result = msg?.result;
              if (!result) return;

              const event = result.event;
              if (event === "registering") {
                setStatus("registering");
              } else if (event === "registered") {
                setStatus("registered", result.username || username);
                log(`Registered as ${result.username || username}`);
              } else if (event === "registration_failed") {
                const detail = result.reason || result.code || "registration_failed";
                setStatus("error", String(detail));
                callbacks.onError?.(new Error(String(detail)));
              } else if (event === "unregistered") {
                setStatus("offline");
              } else if (event === "incomingcall") {
                if (callActive) {
                  log("Входящий при активном звонке — decline");
                  sipcall.send({ message: { request: "decline", code: 486 } });
                  return;
                }
                const caller = result.username || result.displayname || "unknown";
                const offerless = !jsep;
                let doAudio = true;
                if (jsep?.sdp) {
                  doAudio = jsep.sdp.indexOf("m=audio ") > -1;
                }
                callActive = true;
                phase = "incoming";
                pendingIncoming = { jsep: jsep || null, offerless, doAudio, caller };
                clearRemote();
                setCallState("incoming", caller);
                log(`Incoming call from ${caller}${offerless ? " (offerless)" : ""}`);
              } else if (event === "calling") {
                if (callActive && phase === "outgoing") {
                  setCallState("dialing", result.username);
                }
              } else if (event === "ringing" || event === "proceeding") {
                if (callActive && phase === "outgoing") {
                  setCallState("ringing", result.username);
                }
              } else if (event === "progress") {
                if (!callActive) return;
                if (phase === "outgoing") {
                  setCallState("ringing", "early media");
                }
                if (jsep) {
                  sipcall.handleRemoteJsep({
                    jsep,
                    error(err) {
                      log(`handleRemoteJsep(progress): ${err}`);
                      doHangupLocal();
                    },
                  });
                }
              } else if (event === "accepted") {
                if (!callActive) return;
                phase = "incall";
                pendingIncoming = null;
                setCallState("in-call", result.username || "");
                if (jsep) {
                  sipcall.handleRemoteJsep({
                    jsep,
                    error(err) {
                      log(`handleRemoteJsep(accepted): ${err}`);
                      doHangupLocal();
                    },
                  });
                }
              } else if (event === "hangup") {
                log(`Remote hangup: ${result.reason || result.code || ""}`);
                const reason = result.reason || (result.code != null ? String(result.code) : "");
                doHangupLocal();
                if (reason) {
                  setCallState("idle", reason);
                }
              }
            },
            onlocaltrack(track, on) {
              log(`local track ${track?.kind} ${on ? "on" : "off"}`);
            },
            onremotetrack(track, mid, on) {
              log(`remote track mid=${mid} ${track?.kind} ${on ? "on" : "off"}`);
              if (destroyed || !callActive) return;
              if (!track || track.kind !== "audio") return;

              if (!on) {
                if (remoteStream) {
                  try {
                    remoteStream.removeTrack(track);
                  } catch {
                    /* ignore */
                  }
                  if (remoteStream.getAudioTracks().length === 0) {
                    clearRemote();
                  }
                }
                return;
              }

              try {
                if (!remoteStream) {
                  remoteStream = new MediaStream([track]);
                } else if (!remoteStream.getAudioTracks().includes(track)) {
                  for (const old of remoteStream.getAudioTracks()) {
                    if (old !== track) {
                      try {
                        remoteStream.removeTrack(old);
                      } catch {
                        /* ignore */
                      }
                    }
                  }
                  if (remoteStream && !remoteStream.getAudioTracks().includes(track)) {
                    remoteStream.addTrack(track);
                  }
                }
                if (remoteStream && callActive) {
                  callbacks.onRemoteStream?.(remoteStream);
                }
              } catch (err) {
                log(`onremotetrack: ${err?.message || err}`);
              }
            },
            oncleanup() {
              log("SIP handle cleanup");
              clearRemote();
              if (callActive) {
                resetCall();
              }
            },
          });
        },
        error(err) {
          const message = typeof err === "string" ? err : err?.message || String(err);
          log(`Janus error: ${message}`);
          callbacks.onError?.(new Error(message));
          setStatus("error", message);
        },
        destroyed() {
          log("Janus session destroyed");
          setStatus("offline");
          setCallState("idle");
        },
      });
    },
  });

  return { destroy, call, hangup, accept, decline, setMute, isMuted: () => muted };
}
