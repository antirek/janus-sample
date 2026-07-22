import { useEffect, useMemo, useRef, useState } from "react";
import { getSipSettings, normalizeNick, saveSipSettings } from "./api.js";
import { startSipRegistration } from "./janusSip.js";
import { createRingtone } from "./ringtone.js";

const NICK_KEY = "softphone.nick";

const DEFAULT_SIP = {
  server: "asterisk",
  username: "1001",
  password: "pass1001",
};

const STATUS_LABELS = {
  offline: "Офлайн",
  connecting: "Подключение к Janus…",
  attaching: "Подключение SIP plugin…",
  registering: "REGISTER…",
  registered: "Registered",
  error: "Ошибка",
};

const CALL_LABELS = {
  idle: "Нет звонка",
  dialing: "Набор…",
  ringing: "Гудки / ожидание…",
  incoming: "Входящий",
  connecting: "Ответ…",
  "in-call": "Разговор",
};

export default function App() {
  const [nickInput, setNickInput] = useState(() => sessionStorage.getItem(NICK_KEY) || "");
  const [nick, setNick] = useState(() => sessionStorage.getItem(NICK_KEY) || "");
  const [sip, setSip] = useState(DEFAULT_SIP);
  const [hasSavedSip, setHasSavedSip] = useState(false);
  const [status, setStatus] = useState("offline");
  const [statusDetail, setStatusDetail] = useState("");
  const [callState, setCallState] = useState("idle");
  const [callDetail, setCallDetail] = useState("");
  const [dialNumber, setDialNumber] = useState("1000");
  const [muted, setMuted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [logLines, setLogLines] = useState([]);
  const sessionRef = useRef(null);
  const remoteAudioRef = useRef(null);
  const ringtoneRef = useRef(null);

  const statusText = useMemo(() => {
    const base = STATUS_LABELS[status] || status;
    return statusDetail ? `${base}: ${statusDetail}` : base;
  }, [status, statusDetail]);

  const callText = useMemo(() => {
    const base = CALL_LABELS[callState] || callState;
    return callDetail ? `${base} (${callDetail})` : base;
  }, [callState, callDetail]);

  const isIncoming = callState === "incoming";
  const inCall =
    callState === "dialing" ||
    callState === "ringing" ||
    callState === "incoming" ||
    callState === "connecting" ||
    callState === "in-call";
  const canDial = status === "registered" && callState === "idle" && !busy;
  const showInCallControls = callState === "in-call" || callState === "dialing" || callState === "ringing";

  function appendLog(line) {
    const stamp = new Date().toLocaleTimeString();
    setLogLines((prev) => [`[${stamp}] ${line}`, ...prev].slice(0, 80));
  }

  function stopRingtone() {
    ringtoneRef.current?.stop();
  }

  function stopSession() {
    stopRingtone();
    sessionRef.current?.destroy();
    sessionRef.current = null;
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
    setCallState("idle");
    setCallDetail("");
    setMuted(false);
  }

  useEffect(() => {
    ringtoneRef.current = createRingtone();
    return () => {
      ringtoneRef.current?.stop();
      ringtoneRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (callState === "incoming") {
      ringtoneRef.current?.start().catch(() => {
        /* autoplay blocked — редкий случай после user gesture на странице */
      });
      return () => stopRingtone();
    }
    stopRingtone();
    return undefined;
  }, [callState]);

  useEffect(() => () => stopSession(), []);

  async function enterWithNick(rawNick) {
    const value = normalizeNick(rawNick);
    if (!value) {
      setError("Введите ник");
      return;
    }
    setError("");
    setBusy(true);
    stopSession();
    setStatus("offline");
    setStatusDetail("");

    try {
      sessionStorage.setItem(NICK_KEY, value);
      setNick(value);
      setNickInput(value);

      const saved = await getSipSettings(value);
      if (saved) {
        setSip(saved);
        setHasSavedSip(true);
        appendLog(`Загружены SIP-настройки для ${value}`);
      } else {
        setSip(DEFAULT_SIP);
        setHasSavedSip(false);
        appendLog(`Для ${value} настроек ещё нет — заполните форму`);
      }
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSaveAndRegister(event) {
    event.preventDefault();
    if (!nick) return;

    setError("");
    setBusy(true);
    stopSession();

    try {
      await saveSipSettings(nick, sip);
      setHasSavedSip(true);
      appendLog("SIP-настройки сохранены в Mongo");

      sessionRef.current = startSipRegistration(
        { ...sip, displayName: nick },
        {
          onLog: appendLog,
          onStatus(next, detail) {
            setStatus(next);
            setStatusDetail(detail || "");
          },
          onCallState(next, detail) {
            setCallState(next);
            setCallDetail(detail || "");
            if (next === "idle" || next === "incoming") {
              setMuted(false);
            }
          },
          onRemoteStream(stream) {
            if (remoteAudioRef.current) {
              remoteAudioRef.current.srcObject = stream;
              if (stream) {
                remoteAudioRef.current.play().catch((err) => {
                  appendLog(`audio.play: ${err.message || err}`);
                });
              }
            }
          },
          onError(err) {
            setError(err.message);
          },
        },
      );
    } catch (err) {
      setError(err.message || String(err));
      setStatus("error");
    } finally {
      setBusy(false);
    }
  }

  function onLogout() {
    stopSession();
    sessionStorage.removeItem(NICK_KEY);
    setNick("");
    setNickInput("");
    setHasSavedSip(false);
    setSip(DEFAULT_SIP);
    setStatus("offline");
    setStatusDetail("");
    setError("");
  }

  function onUnregister() {
    stopSession();
    setStatus("offline");
    setStatusDetail("");
    appendLog("Unregister / session destroyed");
  }

  function onCall(event) {
    event.preventDefault();
    setError("");
    sessionRef.current?.call(dialNumber);
  }

  function onHangup() {
    setError("");
    sessionRef.current?.hangup();
  }

  function onAccept() {
    setError("");
    sessionRef.current?.accept();
  }

  function onDecline() {
    setError("");
    sessionRef.current?.decline();
  }

  function onToggleMute() {
    const next = !muted;
    sessionRef.current?.setMute(next);
    setMuted(next);
  }

  if (!nick) {
    return (
      <div className="page">
        <header className="header">
          <h1>Janus SIP Softphone</h1>
          <p className="lede">MVP: ник = пользователь. Без пароля приложения.</p>
        </header>

        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            enterWithNick(nickInput);
          }}
        >
          <label>
            Ник
            <input
              autoFocus
              value={nickInput}
              onChange={(e) => setNickInput(e.target.value)}
              placeholder="alice"
              disabled={busy}
            />
          </label>
          {error ? <p className="error">{error}</p> : null}
          <button type="submit" disabled={busy}>
            Войти
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="page">
      <header className="header">
        <h1>Janus SIP Softphone</h1>
        <p className="lede">
          Пользователь: <strong>{nick}</strong>
          {hasSavedSip ? " · SIP сохранён" : " · SIP ещё не сохраняли"}
        </p>
        <button type="button" className="linkish" onClick={onLogout}>
          Сменить ник
        </button>
      </header>

      <section className="card status-card">
        <div className={`pill status-${status}`}>{statusText}</div>
        {status === "registered" ? (
          <button type="button" onClick={onUnregister} disabled={inCall}>
            Отключить REGISTER
          </button>
        ) : null}
      </section>

      <form className="card" onSubmit={onSaveAndRegister}>
        <h2>SIP-настройки</h2>
        <p className="hint">
          Server — адрес <em>с точки зрения Janus</em> в Docker (обычно{" "}
          <code>asterisk</code>). Логин тестового стенда: <code>1001</code> /{" "}
          <code>pass1001</code>. Второй абонент: <code>1002</code> /{" "}
          <code>pass1002</code>.
        </p>

        <label>
          SIP-сервер
          <input
            value={sip.server}
            onChange={(e) => setSip((s) => ({ ...s, server: e.target.value }))}
            placeholder="asterisk"
            disabled={busy || status === "registering" || status === "connecting" || inCall}
          />
        </label>
        <label>
          Логин (extension)
          <input
            value={sip.username}
            onChange={(e) => setSip((s) => ({ ...s, username: e.target.value }))}
            placeholder="1001"
            disabled={busy || status === "registering" || status === "connecting" || inCall}
          />
        </label>
        <label>
          Пароль
          <input
            type="password"
            value={sip.password}
            onChange={(e) => setSip((s) => ({ ...s, password: e.target.value }))}
            placeholder="pass1001"
            disabled={busy || status === "registering" || status === "connecting" || inCall}
          />
        </label>

        {error ? <p className="error">{error}</p> : null}

        <button type="submit" disabled={busy || inCall}>
          Сохранить и зарегистрировать
        </button>
      </form>

      {isIncoming ? (
        <section className="card incoming-card">
          <h2>Входящий звонок</h2>
          <div className={`pill call-incoming`}>{callText}</div>
          <p className="hint">Разрешите микрофон при ответе.</p>
          <div className="incoming-actions">
            <button type="button" className="success" onClick={onAccept}>
              Принять
            </button>
            <button type="button" className="danger" onClick={onDecline}>
              Отклонить
            </button>
          </div>
        </section>
      ) : null}

      <section className="card">
        <h2>Звонок</h2>
        <p className="hint">
          Исходящие: <code>1000</code> Playback, <code>1004</code> Echo,{" "}
          <code>1002</code> на второго абонента. Входящие: зарегистрируйте{" "}
          <code>1001</code>, со второй вкладки зайдите как другой ник с{" "}
          <code>1002</code> и позвоните на <code>1001</code>.
        </p>
        <div className={`pill call-${callState}`}>{callText}</div>

        <form className="dial-row" onSubmit={onCall}>
          <label className="dial-field">
            Номер
            <input
              value={dialNumber}
              onChange={(e) => setDialNumber(e.target.value)}
              placeholder="1000"
              disabled={!canDial}
            />
          </label>
          {!inCall ? (
            <button type="submit" disabled={!canDial || !dialNumber.trim()}>
              Позвонить
            </button>
          ) : showInCallControls || callState === "connecting" ? (
            <button type="button" className="danger" onClick={onHangup}>
              Сбросить
            </button>
          ) : null}
        </form>

        {callState === "in-call" ? (
          <button type="button" className="secondary" onClick={onToggleMute}>
            {muted ? "Включить микрофон" : "Mute"}
          </button>
        ) : null}

        <audio ref={remoteAudioRef} autoPlay playsInline />
      </section>

      <section className="card">
        <h2>Лог</h2>
        <pre className="log">{logLines.length ? logLines.join("\n") : "Пока пусто"}</pre>
      </section>
    </div>
  );
}
