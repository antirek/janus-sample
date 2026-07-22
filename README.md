# Janus SIP Softphone (localhost MVP)

Браузерный softphone: **ник → SIP-настройки в Mongo → Janus SIP plugin → REGISTER на Asterisk**.

## Стек

| Сервис | Порт |
|--------|------|
| Call UI (Vite) | http://localhost:3100 |
| API | http://localhost:3101 |
| **Monitor** | **http://localhost:3110** |
| Janus WS / HTTP / Admin | `ws://localhost:8188` , `:8088` , Admin `:7088` |
| Asterisk SIP | UDP/TCP 5060 (только локальный стенд) |
| MongoDB | только внутри Docker-сети |

> Порты UI/API сдвинуты на **3100/3101**, чтобы не пересекаться с livekit-sample (3000/3001).

Тестовые extensions Asterisk:

| Ext | Password / действие |
|-----|---------------------|
| 1001 | pass1001 (REGISTER softphone) |
| 1002 | pass1002 (второй endpoint) |
| **1000** | **Playback** мелодии `custom/hello.wav` (~4 с) |
| 1003 | Playback ×3 (~12 с) |
| 1004 | Echo (говорите — слышите себя) |

**Важно:** в поле SIP-сервер указывайте hostname **с точки зрения контейнера Janus**, обычно `asterisk` (не `localhost`).

## Быстрый старт

```bash
# инфраструктура + API
docker-compose up -d --build

# UI на хосте
cd web && npm install && npm run dev
```

1. Откройте http://localhost:3100
2. Введите ник (например `alice`)
3. Оставьте server=`asterisk`, username=`1001`, password=`pass1001`
4. «Сохранить и зарегистрировать» → статус **Registered**
5. Наберите `1000` → «Позвонить» → должна играть мелодия (разрешите микрофон)

### Входящий звонок

1. Вкладка A: ник `alice`, SIP `1001` / `pass1001` → Registered  
2. Вкладка B (другое окно/профиль): ник `bob`, SIP `1002` / `pass1002` → Registered  
3. С B позвоните на `1001`  
4. На A: **Принять** / **Отклонить**

### Monitor (Janus)

Откройте http://localhost:3110 — только Janus Admin API:
- кто REGISTER’нут (`display_name` = ник softphone);
- активные разговоры (`call_status`, `callee`).

Mongo для монитора не используется.

Проверка на Asterisk (стенд):

```bash
docker-compose exec asterisk asterisk -rx "pjsip show contacts"
docker-compose exec asterisk asterisk -rx "core show channels"
```

## API

- `GET /api/health`
- `GET /api/users/:nick/sip`
- `PUT /api/users/:nick/sip` — body: `{ "server", "username", "password" }`

Ник нормализуется: trim + lower-case.
