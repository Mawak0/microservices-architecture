# Доставка принятого бланка из Intake в Review

При обычном запуске за маршрут отвечает сам Intake. [OutboxWorker](../../services/intake/src/Olympiad.Intake.Api/Workers.cs) забирает сохранённые события, а [ReviewDelivery](../../services/intake/src/Olympiad.Intake.Infrastructure/Http/ReviewDelivery.cs) отправляет их по HTTP. Отдельный процесс для пересылки событий запускать не требуется.

- После сохранения снимка и задания в PostgreSQL Intake выдаёт квитанцию загрузки (`202`). После проверки QR и допуска он сохраняет фотографию в S3, а принятый ответ и `ReceiptAccepted` фиксирует в одной транзакции.
- Для `ReceiptAccepted` адаптер вызывает `POST /integrations/receipts` в Review с `Idempotency-Key`, равным `eventId`. Для `IntakeClosed` он вызывает `POST /integrations/intake-closures`. Удаление отклонённого снимка (`UploadAbandoned`) выполняется в S3.
- Review сверяет ответ через `GET /receipts/{receiptId}` в Intake, получает эталон через `GET /tasks/{taskId}` и сохраняет задание вместе с записью inbox. После фиксации он возвращает идентификатор проверки и заголовки `Operation-Id`, `Process-Version`, `Checkpoint: ReviewRegistered`. Intake проверяет подтверждение и завершает операцию. [Подробности о повторах](durable-workflows.md).

При пересъёмке тот же адаптер доставляет `RetakeImageStored` в `POST /integrations/retake-images`. Intake проверяет идентификаторы запроса и ответа и версию фотографии, затем фиксирует `RetakeRegistered`. Новая версия относится к существующему делу.

## Настройка обычного запуска

Задайте переменные окружения **отдельно для каждого процесса**. В примере имена `intake`, `review` и `materials` разрешаются во внутренней сети. Подставьте адреса, доступные из соответствующего сервиса. Указывайте базовые URL без пути операции.

| Процесс | Переменная | Значение или назначение |
|---|---|---|
| Intake | `Dependencies__ReviewBaseUrl` | `http://review:8080` для доставки событий |
| Intake | `Dependencies__MaterialsBaseUrl` | `http://materials:8080` для проверки QR |
| Intake | `Dependencies__TeamsBaseUrl` | API допуска команд |
| Review | `Dependencies__ReceiptsBaseUrl` | `http://intake:8080` для обратной сверки принятого ответа |
| Review | `Dependencies__TasksBaseUrl` | Библиотека задач с эталонными ответами |
| Review | `Dependencies__EventsBaseUrl` | Приёмник собственных событий Review, включая вердикты |
| Оба | `Dependencies__IdentityBaseUrl` | Сервис идентификации с `POST /auth/introspect` |
| Оба | `Dependencies__GamesBaseUrl` | API игр со статусом, сроками и версией допуска |
| Оба | `Dependencies__AccessToken` | Служебный токен данного отправителя без префикса `Bearer` |
| Оба | `Workflows__Enabled` | `true` по умолчанию |
| Оба | `Storage__ConnectionString` | Своя база PostgreSQL и роль для каждого сервиса |

Для соседних систем за общим шлюзом можно задать `Dependencies__BaseUrl`. Адрес конкретной зависимости имеет приоритет. Проверьте, что служебный токен Intake даёт роль `integration` в Review и доступ к проверке бланка в Materials. Служебному токену Review нужна роль `integration` в Intake и доступ к эталонам. Сервисы сами добавляют префикс `Bearer` при отправке запроса.

Настройте для Intake `S3__Endpoint`, `S3__Region`, `S3__AccessKey` и `S3__SecretKey` по [инструкции хранилища](../../deploy/README.md). Используйте окружение `Production`. При S3 и включённых долговременных операциях [регистрация зависимостей Intake](../../services/intake/src/Olympiad.Intake.Api/Composition.cs) выбирает прямую доставку. В окружениях `ContractTests` и `Testing` или при отключённых операциях используется другой путь через `Dependencies__EventsBaseUrl` и `POST /events`.

Запустите [Materials](../../services/materials/README.md) и внешние зависимости. В корне репозитория выполните каждую команду в отдельном терминале с настройками соответствующего сервиса.

```sh
dotnet run --no-launch-profile --project services/intake/src/Olympiad.Intake.Api
dotnet run --no-launch-profile --project services/review/src/Olympiad.Review.Api
```

Адреса прослушивания задаёт `ASPNETCORE_URLS`. Проверьте `GET /health` обоих API из сети вызывающего сервиса.

## Проверка от фотографии до задания

Возьмите открытую игру с синхронизированной сессией приёма, допущенную команду и ещё не сданный бланк из Materials. Подготовьте читаемый PNG со штатным QR. Для команд ниже нужны Bash, curl и jq. Задайте `INTAKE_URL`, `REVIEW_URL` без завершающего слеша, `GAME_ID`, `QR_TOKEN`, путь `PHOTO`, токены наблюдателя `OBSERVER_TOKEN` и проверяющего `CHECKER_TOKEN`. Выберите уникальный `UPLOAD_KEY` для этой сдачи. Сохраняйте его при повторе запроса.

### 1. Получите квитанцию загрузки от имени наблюдателя

```bash
set -euo pipefail
upload=$(
  base64 < "$PHOTO" | tr -d '\r\n' |
    jq -Rs --arg qr "$QR_TOKEN" \
      '{qrToken:$qr, imageBase64:., imageMediaType:"image/png", legibilityConfirmed:true}' |
    curl -fsS "$INTAKE_URL/receipts" \
      -H "Authorization: Bearer $OBSERVER_TOKEN" \
      -H "Idempotency-Key: $UPLOAD_KEY" -H 'Content-Type: application/json' \
      --data-binary @-
)
operation=$(jq -er '.operationId' <<<"$upload")
```

Для новой загрузки ожидается `202`, `Operation-Id` и `Operation-Location: /operations/{id}`. Квитанция подтверждает запись задания. Окончательный результат доступен по адресу операции.

### 2. Дождитесь подтверждения Review

```bash
for attempt in {1..60}; do
  state=$(curl -fsS -H "Authorization: Bearer $OBSERVER_TOKEN" \
    "$INTAKE_URL/operations/$operation")
  case "$(jq -r '.status' <<<"$state")" in
    Completed|Failed) break ;;
  esac
  sleep 1
done
jq '{operationId,status,resourceId,lastError}' <<<"$state"
receipt=$(jq -er 'select(.status == "Completed") | .resourceId' <<<"$state")
```

При `Failed` проверьте `lastError`. Если операция осталась в `AwaitingCheckpoint`, проверьте прямой и обратный адреса, доступ к эталону и права обеих служебных учётных записей. После устранения причины повторите шаг 2 с тем же идентификатором.

### 3. Найдите задание от имени проверяющего

```bash
cursor=0
matches=0
while true; do
  page=$(curl -fsSG "$REVIEW_URL/checks" -H "Authorization: Bearer $CHECKER_TOKEN" \
    --data-urlencode "gameId=$GAME_ID" --data-urlencode "cursor=$cursor" \
    --data-urlencode "limit=100")
  found=$(jq -c --arg id "$receipt" '[.items[] | select(.receiptId == $id)]' <<<"$page")
  jq '.[] | {id,receiptId,gameId,taskId,status}' <<<"$found"
  count=$(jq length <<<"$found")
  matches=$((matches + count))
  cursor=$(jq -r '.nextCursor // empty' <<<"$page")
  [[ -n "$cursor" ]] || break
done
echo "Найдено дел по квитанции — $matches"
test "$matches" -eq 1
```

У задания `receiptId` совпадает с `resourceId` операции, а `gameId` и `taskId` соответствуют бланку. До назначения статус равен `pending`. При повторной доставке с прежним `eventId` Review возвращает то же дело. Если проверяющий уже забрал ответ, статус может измениться.

Для проверки восстановления в изолированном окружении остановите Review перед сдачей нового бланка. Дождитесь `AwaitingCheckpoint`, перезапустите Intake с той же базой и S3, затем запустите Review. Повторите шаги 2 и 3. Должна завершиться исходная операция и появиться ровно одно дело с тем же `receiptId`.
