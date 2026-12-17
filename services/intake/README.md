# Олимпиадная платформа: сервис приёма бланков

Реализованный backend на C# 12 / .NET 8 / ASP.NET Core и PostgreSQL.
Контракт 0.3 и исходные 30 приёмочных сценариев сохранены. Domain, Application,
Infrastructure и Api — отдельные проекты с проверяемым направлением зависимостей.
Подробности решений SOLID, сохранения и восстановления: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Покрытие всех четырёх слоёв и исправление проверки перезапуска:
[docs/COVERAGE.md](docs/COVERAGE.md). CI проверяет общий порог покрытия 90%.

## Проверка

Требуются .NET SDK 8 и Node.js 22+. Пакеты закреплены в csproj/package-lock.json.

```sh
npm ci
npm test
dotnet test Olympiad.Intake.sln
npm run test:service
dotnet build Olympiad.Intake.sln --configuration Release
```

npm test проверяет схемы и тестовый стенд. dotnet test проверяет агрегаты,
сценарии, фактические архитектурные границы, PostgreSQL rollback/restart/outbox,
отмену, конкурентные запросы и реальные PNG/JPEG/неоднозначные QR.
npm run test:service собирает настоящий API, запускает отдельный процесс внешних
заглушек, создаёт временную PostgreSQL, выполняет неизменённые I01–I30 и дополнительные
проверки реального перезапуска, затем останавливает процессы и удаляет временные данные.
Заглушки не выполняют логику сервиса приёма.

## Локальный запуск

Сначала запустите внешние зависимости или npm run fixtures в другом терминале.

```powershell
$env:Dependencies__BaseUrl = 'http://127.0.0.1:19100'
$env:Dependencies__AccessToken = 'test-system' # только локальный стенд
$env:ASPNETCORE_URLS = 'http://127.0.0.1:8082'
dotnet run --project src/Olympiad.Intake.Api
```

Требуется Storage__ConnectionString с адресом PostgreSQL; значения по умолчанию нет. GET /health не требует credentials.
В обычном окружении сервис использует системное UTC-время.
Для управляемых часов стенда задайте ASPNETCORE_ENVIRONMENT=ContractTests
и Dependencies__ClockBaseUrl; в другом окружении эта настройка запрещена.

## Квитанция загрузки

При включённых долговечных операциях `POST /receipts` сохраняет снимок вместе с заданием в PostgreSQL и возвращает `202` до распознавания QR и запросов допуска. `Operation-Id` идентифицирует сохранённую загрузку, а `Operation-Location` указывает на `GET /operations/{id}`. Повтор с тем же ключом и снимком сохраняет этот ID. После фоновой проверки повтор может вернуть уже сохранённый результат. Номер принятого ответа доступен в `resourceId`, а окончательный отказ — в `lastError`. Только подтверждённый приём создаёт `ReceiptAccepted`.

## Конфигурация

[Как подключить доставку в Review и проверить появление задания](../../docs/architecture/intake-review-routing.md)

| Параметр | Назначение |
|---|---|
| Dependencies__BaseUrl | Необязательный общий базовый URL зависимостей |
| Dependencies__IdentityBaseUrl | POST /auth/introspect |
| Dependencies__GamesBaseUrl | GET /games/{id} |
| Dependencies__TeamsBaseUrl | GET /teams/{id} |
| Dependencies__MaterialsBaseUrl | POST /blank-verifications |
| Dependencies__ReviewBaseUrl | Базовый URL Review для прямой доставки из outbox при S3 и включённых операциях |
| Dependencies__ImagesBaseUrl | HTTP-хранилище для окружений ContractTests и Testing |
| Dependencies__EventsBaseUrl | Приёмник /events в тестовом режиме или при отключённых долговременных операциях |
| Dependencies__AccessToken | Необязательный Bearer для доверенных интеграций |
| Dependencies__ClockBaseUrl | GET /clock, исключительно ContractTests |
| Storage__ConnectionString | Host=localhost;Port=55432;Database=intake;Username=intake;Password=... |
| Runtime__MaximumImageBytes | Лимит снимка, 1..15728640 байтов, по умолчанию 15 MiB |
| ASPNETCORE_URLS | Адрес API, пример http://127.0.0.1:8082 |

Отдельный URL приоритетнее общего. HTTP-клиенты и соединения освобождаются;
пул HTTP-соединений обновляется каждые пять минут. Приём ограничивает снимки
также 25 миллионами пикселей и проверяет заявленный PNG/JPEG против фактического
формата. Лимит HTTP body — 24 MiB для JSON с base64.
Для production нужны реальные доверенные поставщики, TLS, политика хранения и
уборка незавершённых объектов внешнего хранилища. Детали — в архитектурном документе.

## Документы и API

- SERVICE.md — бизнес-правила и границы ответственности.
- CONTRACTS.md — согласованные решения.
- contracts/openapi.json — OpenAPI 3.1, contracts/events.schema.json — события.
- contracts/requirements.md — трассировка исходных сценариев.
- contracts/ui-requirements.md — требования к интерфейсу камеры.
- test-support/README.md — протокол внешних зависимостей для локального стенда.
- IMPLEMENTATION.md — единый стандарт трёх реализаций.

Сервис не получает эталоны, не ставит вердикты и не пересчитывает баллы.
Роли приходят от настроенного провайдера идентификации. Администратор наследует
возможности остальных ролей; комбинации глобальных ролей суммируются.
Не запускайте приёмочные тесты против production: они намеренно создают записи.

Соседние ветки: contracts/materials-service и contracts/review-service.
Все три backend-реализации используют один стек; их external gateways позволяют
подключить отдельные экземпляры сервисов вместо заглушек.

Фотографии и PDF хранятся в закрытом S3. Настройки S3, проверка файлов и резервное копирование: [deploy/README.md](../../deploy/README.md).

Изменяющие запросы сохраняются до выполнения и повторяются после временного сбоя. `Operation-Id`, `Operation-Status`, `Operation-Location` связывают HTTP-ответ со статусом `GET /operations/{id}`. Ответ `202` означает долговременное принятие в обработку; окончание контролируется статусом операции. Подробности: [саги и контрольные точки](../../docs/architecture/durable-workflows.md).
