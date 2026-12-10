# Разворачивание Volna на бесплатном сервере

Приложение — обычный Node.js-сервер (Express + WebSocket + SQLite), поэтому его можно
поднять где угодно, где есть Node 22 и постоянный диск. Ниже — рабочие бесплатные варианты
от «за 10 минут» до «навсегда и по-взрослому».

> Важно: микрофон и звонки в браузере работают только по **HTTPS** (или на `localhost`).
> Все варианты ниже, кроме голого VPS без сертификата, дают HTTPS автоматически.

---

## Вариант A. alwaysdata Free — бесплатно навсегда (рекомендую для старта)

Бесплатный план: **1 ГБ SSD, 256 МБ RAM, ¼ CPU**, свой адрес `*.alwaysdata.net`,
поддержка Node.js и WebSocket, данные не пропадают при перезапуске.

1. Зарегистрируйтесь на <https://www.alwaysdata.com> → план **Free**.
2. В панели: **Sites → Add a site → Node.js**.
   - Address: `ваш_логин.alwaysdata.net` (или свой домен);
   - Working directory: `/home/ваш_логин/volna`;
   - Command: `node server/index.js`;
   - Environment: `NODE_ENV=production`, `DATA_DIR=/home/ваш_логин/volna-data`.
3. Загрузите проект по SFTP/SSH (без `node_modules`, `data`, `android`, `screenshots`):

   ```bash
   rsync -av --exclude node_modules --exclude data --exclude android \
     --exclude screenshots --exclude '*.log' ./ логин@ssh-логин.alwaysdata.net:~/volna/
   ssh логин@ssh-логин.alwaysdata.net
   cd ~/volna && npm ci --omit=dev
   ```

   На Windows без rsync можно собрать архив и загрузить через FileZilla/WinSCP.
4. Перезапустите сайт в панели. Проверка: `https://ваш_логин.alwaysdata.net/api/health`
   должен вернуть `{"ok":true,...}`.
5. В приложении: **Профиль → Сервер** → вставьте этот HTTPS-адрес.

Лимитов 1 ГБ хватает на личную переписку и фото; файлы хранятся в
`DATA_DIR/uploads`, база — `DATA_DIR/volna.db`.

---

## Вариант B. Oracle Cloud Always Free — настоящий VPS бесплатно

Даёт ARM-сервер (до 4 ядер / 24 ГБ RAM в сумме), публичный IP и полный контроль.
Нужна банковская карта для верификации (списаний на Always Free нет).

1. Регистрация: <https://www.oracle.com/cloud/free/> → Always Free.
2. Создайте VM: **Ubuntu 22.04/24.04, Ampere A1 (ARM), 1–2 OCPU, 6–12 ГБ RAM**,
   выдайте публичный IPv4, скачайте SSH-ключ.
3. В **Security List / NSG** откройте входящие TCP 22, 80, 443.
4. На сервере:

   ```bash
   sudo apt update && sudo apt install -y caddy
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt install -y nodejs
   sudo useradd -r -m -d /opt/volna volna
   ```

5. Скопируйте проект (с локальной машины):

   ```bash
   scp -r server public package.json package-lock.json ubuntu@IP:/tmp/volna
   sudo mv /tmp/volna/* /opt/volna/ && cd /opt/volna && sudo npm ci --omit=dev
   ```

6. Служба — файл `deploy/volna.service` из репозитория:

   ```bash
   sudo cp deploy/volna.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now volna
   ```

7. HTTPS через Caddy (`deploy/Caddyfile`): замените `volna.example.com` на свой домен
   (можно бесплатный DuckDNS/No-IP), затем `sudo systemctl reload caddy`.
8. Откройте `https://ваш-домен/api/health` и укажите адрес в приложении.

---

## Вариант C. Render Free — быстрый демо-хостинг

В репозитории есть `render.yaml`: **New → Blueprint → подключить репозиторий**.
Бесплатный веб-сервис даёт HTTPS и WebSocket, но:

- засыпает после 15 минут простоя (первый запрос ~30–60 с);
- **диск эфемерный** — база и файлы обнуляются при каждом деплое/рестарте.

Для постоянного хранения добавьте платный Disk (Starter + disk) или используйте вариант A/B.
`render.yaml` уже передаёт `NODE_ENV=production` и health-check.

---

## Вариант D. Docker на любом сервере

```bash
docker build -t volna .
docker run -d --name volna --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v volna-data:/data \
  -e SESSION_SECRET="$(openssl rand -hex 32)" \
  volna
```

Сверху поставьте Caddy/Nginx с HTTPS. Том `/data` хранит базу, загрузки и `secret.key`.

---

## Шифрование

- **Личные чаты — сквозное (E2EE).** На каждом устройстве WebCrypto генерирует пару
  ECDH P-256; приватный ключ остаётся в `localStorage`, на сервер уходит только открытый
  ключ (`POST /api/e2ee/key`). Общий секрет выводится на устройствах (ECDH → AES-GCM-256),
  сервер получает и хранит только шифротекст вида `v1.<iv>.<ciphertext>`.
  Поэтому даже администратор сервера не прочитает личные сообщения.
- **Ключ привязан к устройству.** Как в секретных чатах Telegram: переустановка приложения
  или вход с другого устройства не расшифрует старые сообщения (ключ не покидает устройство).
- **Редактирование и ответы** тоже шифруются; цитаты расшифровываются на клиенте.
- **Группы и медиа** пока защищены транспортом (HTTPS), как облачные чаты Telegram.
  Для фото/файлов можно добавить клиентское шифрование блоба — архитектура готова.
- **Звонки** идут напрямую между устройствами по WebRTC (DTLS-SRTP), сервер только
  сигнализирует; звук через сервер не проходит.
- Сервер видит метаданные: кто, кому и когда писал — но не содержимое.

Проверка вручную: в БД `messages.text` для личных сообщений лежит `v1.…`, а не текст.
Автотест: `node scripts/e2ee-test.mjs`.

---

## Что бэкапить

`DATA_DIR` целиком: `volna.db`, `volna.db-wal`, `uploads/`, `secret.key`.
Потеря `secret.key` разлогинит всех (сессии подписываются им), но не затронет сообщения.
Приватные ключи E2EE бэкапу не подлежат — они только на устройствах пользователей.

---

## Деплой на alwaysdata Free (сделан)

Сайт #1121351 (laptop-1007.alwaysdata.net) переключён с PHP на Node.js:

- тип: Node.js, команда `node server/index.js`, working directory `volna`;
- Node.js 24; окружение: `NODE_ENV=production`, `PORT=8100` (alwaysdata сама задаёт `HOST=fd00::8:2955`); `SMTP_FROM` — необязательно;
- сайт работает: https://laptop-1007.alwaysdata.net/api/health → {"ok":true,...}.

Подтверждение e-mail: в production код отправляется **письмом** на адрес пользователя.
Сервер использует системный `msmtp` (на alwaysdata — релей `smtpout1.paris1.alwaysdata.com`) и отправителя
`SMTP_FROM` (по умолчанию `volna@laptop-1007.alwaysdata.net`). Пилот-режим (`PILOT`) **убран**.
Если письмо не приходит: проверьте `admin/logs/sites`, что `msmtp` доступен, релей принимает письмо,
SPF/DKIM домена отправителя, папку спама; на других хостингах подключите SMTP (SMTP.ru / Twilio SendGrid /
Brevo / Postmark) или SMS-провайдер (SMS.ru / Twilio) в `sendVerificationEmail()`.

Отправка SMS для номеров +7 пока не подключена: в production регистрация по телефону вернёт ошибку
«Отправка SMS не подключена. Используйте e-mail.»; вход по паролю для уже зарегистрированных номеров работает.
В dev-режиме (`NODE_ENV !== 'production'`) код возвращается клиенту для тестов.

Демо-пользователи с развёртывания удалены; регистрация открыта. Демо-данные только для локальных тестов:
`node scripts/seed.mjs` (в dev-режиме), аккаунты +79990000001/2/3, пароль `volna123`.

Ограничение alwaysdata: прокси не пробрасывает WebSocket upgrade (WSS), поэтому в реальном времени
(ответы, реакции, индикаторы «печатает», звонки через сигнализацию) на публичном URL не работает.
HTTP (логин, история, загрузки, E2EE) работает. Для полноценного realtime используйте VPS/CF Tunnel.

APK: android/app/build/outputs/apk/debug/app-debug.apk.
