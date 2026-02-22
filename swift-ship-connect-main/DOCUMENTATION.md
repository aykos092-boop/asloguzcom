# Asloguz Logistics — Technical Documentation

## Содержание
1. [Архитектура](#архитектура)
2. [Аутентификация и роли](#аутентификация-и-роли)
3. [База данных — схема](#база-данных)
4. [Модуль документов](#модуль-документов)
5. [Стадии сделки и блокировки](#стадии-сделки)
6. [Подпись документов (OTP)](#подпись-документов)
7. [Storage](#storage)
8. [Edge Functions](#edge-functions)
9. [Локальный запуск](#локальный-запуск)
10. [Деплой](#деплой)
11. [Чек-лист тестирования](#чек-лист-тестирования)

---

## Архитектура

```
Browser (React 18 + Vite)
  │
  ├─ Firebase Auth ──────────────────────────► Google / Email auth
  │
  ├─ Supabase JS Client (anon key) ─────────► public.* tables (RLS OFF, Firebase UID as TEXT)
  │
  └─ Supabase Edge Functions (Deno) ────────► service_role DB + Storage
       ├─ telegram-login      ← OTP send/verify, session management
       ├─ profile-sync        ← upsert profile after any login
       ├─ upload-document     ← file upload to private bucket
       ├─ get-signed-url      ← temporary URL for file viewing
       └─ sign-document       ← OTP signature flow

Storage (private bucket "documents")
  └─ {entity_id}/{category}/{doc_type}/{uuid}.{ext}
```

**Почему RLS отключён:** Firebase UID — это строка (`TEXT`), а не `UUID`. Supabase RLS работает через `auth.uid()` (встроенная Supabase Auth). Раз мы используем Firebase, `auth.uid()` всегда NULL → RLS не даст работать. Доступ контролируется на уровне Edge Functions (service_role).

---

## Аутентификация и роли

### Провайдеры

| Провайдер | user_id format | Пример |
|-----------|---------------|--------|
| Firebase email/password | Firebase UID | `uIgIpjzRKreOuhx8ixDa` |
| Firebase Google OAuth | Firebase UID | `uIgIpjzRKreOuhx8ixDa` |
| Telegram OTP | `tg_<phone>` | `tg_998901234567` |

### Роли

| Роль | Возможности |
|------|------------|
| `client` | Создаёт заказы, просматривает документы (read-only) |
| `carrier` | Принимает заказы, загружает документы, подписывает |
| `admin` | Одобряет/отклоняет документы, управляет пользователями |

### Profile Sync Flow

После любого успешного входа вызывается `profile-sync` Edge Function:

```
1. Telegram login → loginWithTelegram() → syncTelegramProfile()
                                              ↓
                                       profile-sync EF
                                              ↓
                                      UPSERT profiles
                                      UPSERT user_roles

2. Firebase login → signIn() → syncFirebaseProfile()
                                    ↓
                             profile-sync EF (verifies Firebase JWT)
                                    ↓
                            UPSERT profiles
```

---

## База данных

### Ключевые таблицы

```sql
-- Пользователи
profiles        (user_id TEXT unique, email, phone, full_name, auth_method, referral_code, ...)
user_roles      (user_id TEXT, role app_role)

-- Бизнес-процесс
orders          (id, client_id, cargo_type, weight, pickup_address, delivery_address,
                 status order_status, is_international, ...)
responses       (order_id, carrier_id, price, delivery_time, is_accepted)
deals           (order_id, client_id, carrier_id, agreed_price, status deal_status, ...)
messages        (deal_id|order_id, sender_id, content)
gps_locations   (deal_id, carrier_id, lat, lon)
ratings         (deal_id, rater_id, rated_id, score 1-5)

-- Документы (новые)
drivers         (user_id TEXT unique, full_name, license_number, ...)
vehicles        (carrier_user_id TEXT, plate_number, model, ...)
logistics_documents (order_id|driver_id|vehicle_id, doc_category, doc_type,
                     status doc_status, file_path, doc_hash, ...)
document_signatures (document_id, signer_id, doc_hash, otp_verified_at, ...)
doc_audit_logs  (document_id, actor_id, action, from_status, to_status, ...)
otp_codes       (phone, code, type, reference_id, expires_at, attempts, ...)
```

### ENUMs

```sql
app_role:     client | carrier | admin
order_status: open | in_progress | completed | cancelled
deal_status:  pending | accepted | in_transit | delivered | cancelled
doc_status:   missing | uploaded | approved | rejected | signed
doc_category: cargo | driver | vehicle
```

### Порядок применения миграций

```bash
# В Supabase Dashboard → SQL Editor, выполнить по порядку:
1. supabase/migrations/20260121185155_*.sql  ← существующая base schema
2. supabase/migrations/20260201000001_fix_profiles_and_otp.sql
3. supabase/migrations/20260201000002_documents_module.sql
4. supabase/migrations/20260201000003_storage_setup.sql
```

---

## Модуль документов

### Типы документов по категориям

#### Груз (cargo)
| doc_type | Название |
|----------|---------|
| `bill_of_lading` | Коносамент |
| `packing_list` | Упаковочный лист |
| `commercial_invoice` | Коммерческий инвойс |
| `customs_declaration` | Таможенная декларация (только international) |
| `certificate_of_origin` | Сертификат происхождения (только international) |

#### Водитель (driver)
| doc_type | Название |
|----------|---------|
| `driver_license` | Водительское удостоверение |
| `passport` | Паспорт |
| `medical_certificate` | Медицинская справка |
| `qualification_certificate` | Квалификационный сертификат |

#### Транспорт (vehicle)
| doc_type | Название |
|----------|---------|
| `registration` | Свидетельство о регистрации ТС |
| `insurance` | Страховка (ОСАГО/СМР) |
| `technical_inspection` | Техосмотр |
| `adr_certificate` | ADR сертификат (опасные грузы) |

### Статусы документов

```
missing → [upload] → uploaded → [admin approve] → approved → [sign] → signed
                              ↘ [admin reject]  → rejected → [re-upload] → uploaded
```

---

## Стадии сделки

### Gate checks (блокировки)

#### `before_accept` — Carrier принимает заказ
**Требуются (approved/signed):**
- driver: `driver_license`, `passport`
- vehicle: `registration`, `insurance`

#### `before_departure` — Начало рейса (in_transit)
**Требуются (approved/signed):**
- driver: `driver_license`, `passport`, `medical_certificate`
- vehicle: `registration`, `insurance`, `technical_inspection`
- cargo: `bill_of_lading`, `packing_list`, `commercial_invoice`

#### `international` — Добавляется если `order.is_international = true`
**Дополнительно:**
- cargo: `customs_declaration`, `certificate_of_origin`

### Использование в UI

```tsx
// В компоненте страницы заказа:
import { DocumentsTab } from "@/components/documents/DocumentsTab"
import { StageGateAlert } from "@/components/documents/StageGateAlert"
import { useStageGate, useOrderDocuments } from "@/hooks/useDocuments"

const { data: docs } = useOrderDocuments(orderId)
const gate = useStageGate('before_accept', docs ?? [], order.is_international)

// Блокируем кнопку если gate не пройден:
<Button disabled={!gate.passed}>Принять заказ</Button>
<StageGateAlert gateResult={gate} />

// Вкладка документов:
<DocumentsTab
  orderId={orderId}
  driverId={driverId}
  vehicleId={vehicleId}
  role={role}
  isInternational={order.is_international}
  showGateCheck="before_accept"
/>
```

---

## Подпись документов

### Архитектура (OTP + Audit)

```
1. User clicks "Подписать"
2. Frontend → sign-document EF (action: 'send_otp')
3. EF → внешний OTP API (отправляет код в Telegram бот)
4. EF сохраняет запись в otp_codes (без кода, только метаданные + rate limit)
5. User вводит OTP
6. Frontend → sign-document EF (action: 'verify_otp', otp_code)
7. EF → внешний OTP API (verify)
8. EF создаёт document_signatures:
   - doc_hash (SHA-256 файла)
   - otp_verified_at (timestamp)
   - signer_id, signer_role, signer_name
   - ip_address, user_agent
   - otp_code_hash (SHA-256 кода, НЕ сам код)
9. EF обновляет logistics_documents: status = 'signed'
10. EF записывает в doc_audit_logs
```

### Безопасность OTP

- OTP код **никогда** не сохраняется в открытом виде
- В `otp_codes.code` при отправке хранится `'___SERVER___'` (внешний сервис управляет кодом)
- В `document_signatures.signature_data` → `otp_code_hash` = SHA-256(code + user_id + doc_id)
- Rate limit: 3 попытки, 60 сек кулдаун, блокировка на 15 мин
- Код на клиенте живёт только в поле ввода, не в state/localStorage

### Будущее: реальная ЭЦП

`document_signatures.signature_data (JSONB)` зарезервирован для:
```json
{
  "method": "otp_sms",
  "algorithm": "SHA-256",
  "otp_code_hash": "...",
  // Будущие поля для PKI/ЭЦП:
  "certificate_serial": "...",
  "certificate_issuer": "CN=...",
  "pkcs7_base64": "..."
}
```

---

## Storage

### Бакеты

| Бакет | Публичный | Назначение |
|-------|-----------|-----------|
| `documents` | ❌ Private | Логистические документы |
| `avatars` | ✅ Public | Аватары пользователей |

### Путь к файлам

```
documents/{entity_id}/{category}/{doc_type}/{uuid}.{ext}

Примеры:
documents/550e8400-e29b-41d4-a716-446655440000/cargo/bill_of_lading/abc123.pdf
documents/tg_998901234567/driver/driver_license/def456.jpg
```

### Доступ к файлам

```
Загрузка: upload-document EF (service_role) ← только carrier/admin
Просмотр: get-signed-url EF → временный URL (1 час)
Прямой браузерный доступ: ЗАПРЕЩЁН (RLS policy: always false for anon/authenticated)
```

---

## Edge Functions

| Функция | Метод | Назначение |
|---------|-------|-----------|
| `telegram-login` | POST | OTP login/register/validate/logout |
| `profile-sync` | POST | Upsert профиля после любого входа |
| `upload-document` | POST | Загрузка файла в private storage |
| `get-signed-url` | POST | Получить временный URL файла |
| `sign-document` | POST | OTP-подпись: send_otp / verify_otp |

### Переменные окружения для Edge Functions

Устанавливаются в Supabase Dashboard → Settings → Edge Functions → Secrets:

```
SUPABASE_URL           ← автоматически
SUPABASE_SERVICE_ROLE_KEY ← автоматически
SUPABASE_ANON_KEY      ← автоматически
TELEGRAM_BOT_TOKEN     ← вставить вручную
OTP_API_BASE_URL       ← вставить вручную
VITE_FIREBASE_PROJECT_ID ← вставить вручную (для verify token)
```

---

## Локальный запуск

```bash
# 1. Установить зависимости
npm install   # или: bun install

# 2. Создать .env из шаблона
cp .env.example .env
# Заполнить все YOUR_* значения

# 3. Запустить frontend
npm run dev

# 4. (Опционально) Локальный Supabase
npx supabase start
# Применить миграции:
npx supabase db push

# 5. Деплой Edge Functions
npx supabase functions deploy profile-sync
npx supabase functions deploy upload-document
npx supabase functions deploy get-signed-url
npx supabase functions deploy sign-document
npx supabase functions deploy telegram-login
```

---

## Деплой

### Новый Supabase проект

```bash
# 1. Создать проект на supabase.com
# 2. Получить URL + keys из Settings → API

# 3. Применить все миграции (в SQL Editor, по порядку):
#    20260121185155_*  (base schema)
#    20260201000001_fix_profiles_and_otp.sql
#    20260201000002_documents_module.sql
#    20260201000003_storage_setup.sql

# 4. Установить секреты Edge Functions:
npx supabase secrets set TELEGRAM_BOT_TOKEN=<your_token>
npx supabase secrets set OTP_API_BASE_URL=<your_url>
npx supabase secrets set VITE_FIREBASE_PROJECT_ID=<your_project>

# 5. Деплой всех Edge Functions:
npx supabase functions deploy --no-verify-jwt

# 6. Создать storage buckets (если миграция не создала):
#    Supabase Dashboard → Storage → New Bucket
#    - "documents" (private)
#    - "avatars" (public)
```

---

## Чек-лист тестирования

### A. Аутентификация

- [ ] Регистрация через email + пароль → создаётся профиль в `profiles`
- [ ] Верификация email → `email_verified = true` в profiles
- [ ] Вход через email → вызов `profile-sync`, `last_login_at` обновляется
- [ ] Вход через Google → создаётся/обновляется профиль
- [ ] Регистрация через Telegram OTP → `profiles.auth_method = 'telegram'`
- [ ] Повторный вход через TG → профиль НЕ дублируется (upsert)
- [ ] Выход → localStorage очищается, Firebase signOut вызван

### B. Документы — загрузка

- [ ] Carrier может загрузить PDF (до 50 МБ) для заказа
- [ ] Статус документа меняется: `missing → uploaded`
- [ ] В `doc_audit_logs` появляется запись `action: 'upload'`
- [ ] Клиент НЕ может загрузить документ (403 от upload-document EF)
- [ ] Файл недоступен напрямую через storage URL (403)

### C. Документы — просмотр

- [ ] Carrier видит свои документы через signed URL
- [ ] Client видит документы своего заказа через signed URL
- [ ] Signed URL истекает через 1 час
- [ ] Admin видит все документы

### D. Проверка документов (Admin)

- [ ] Вкладка "Docs" в AdminDashboard показывает все uploaded-документы
- [ ] Admin одобряет → статус `approved`, запись в `doc_audit_logs`
- [ ] Admin отклоняет с комментарием → статус `rejected`, комментарий виден перевозчику
- [ ] Carrier видит комментарий и кнопку "Повторно"

### E. Блокировки стадий (Gate)

- [ ] Carrier не видит активную кнопку "Принять заказ" если нет `driver_license` + `passport` + `registration` + `insurance` (approved)
- [ ] После одобрения всех документов кнопка разблокируется
- [ ] Для international-заказа дополнительно требуется `customs_declaration`
- [ ] `StageGateAlert` показывает список конкретно недостающих документов

### F. Подпись документов (OTP)

- [ ] "Подписать" активна только для `approved`-документов у carrier
- [ ] OTP код приходит в Telegram бот
- [ ] 3 неверных попытки → блокировка 15 мин
- [ ] Кнопка "Повторно через Xс" показывает кулдаун
- [ ] После верного кода: статус `signed`, появляется в `document_signatures`
- [ ] SHA-256 хеш показывается пользователю и копируется
- [ ] OTP код **не** логируется и **не** хранится в открытом виде

### G. Безопасность

- [ ] Firebase ключи читаются из `import.meta.env.*`, не хардкожены
- [ ] В репо нет реальных ключей (проверить `.gitignore` → `.env` игнорируется)
- [ ] Файлы в storage недоступны без signed URL
- [ ] Sign-document EF не возвращает OTP код в ответе
- [ ] `get-signed-url` проверяет принадлежность документа пользователю

---

*Последнее обновление: 2026-02-21*
