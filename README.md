# Олимпиадная платформа

<!-- branch-coverage:start -->
## Покрытие по веткам

Покрытие исполняемых строк .NET-кода, включая все сборки сервиса и API. JavaScript-стенд и тестовые сборки не входят в процент.

| Ветка | Покрытие | Строки | Проверка | Коммит |
| --- | --- | ---: | --- | --- |
| [main](https://github.com/Mawak0/microservices-architecture/tree/main) | [![94.99%](.github/badges/branch-0d6e4079e36703eb.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 2463/2593 | Тесты пройдены | [6caadaf](https://github.com/Mawak0/microservices-architecture/commit/6caadaf5344065a1b225c903e87cc65ee1fd3496) |
| [feature/durable-sagas](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fdurable-sagas) | [![95.24%](.github/badges/branch-8e53671bdb125cb8.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 3064/3217 | Тесты пройдены | [90a3d97](https://github.com/Mawak0/microservices-architecture/commit/90a3d97d73a56e2e942a82bdd82dcfef7d10dcf5) |
| [feature/integrated-storage-stand](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fintegrated-storage-stand) | [![94.84%](.github/badges/branch-9dbe287464c35be2.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 3090/3258 | Тесты пройдены | [88e3c1b](https://github.com/Mawak0/microservices-architecture/commit/88e3c1be737781b25205cf132555eb3f4653d61b) |
| [feature/postgres-storage](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fpostgres-storage) | [![94.75%](.github/badges/branch-5dddf7ddd83ec86e.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 2382/2514 | Тесты пройдены | [061b437](https://github.com/Mawak0/microservices-architecture/commit/061b4373e198810ea599f7793f31ed0078b1c295) |
| [feature/s3-storage](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fs3-storage) | [![94.67%](.github/badges/branch-a2967582acd4fc5d.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 2521/2663 | Тесты пройдены | [18edc93](https://github.com/Mawak0/microservices-architecture/commit/18edc9357f7fd2b75061823cdf647ffe311a24c2) |
| [feature/staff-api-cache](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-api-cache) | [![95.01%](.github/badges/branch-d894d940fa30638d.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 3368/3545 | Есть ошибки тестов/сборки | [732ce8e](https://github.com/Mawak0/microservices-architecture/commit/732ce8e73e777f675f19e3b2b91b7e825ae39a34) |
| [feature/staff-cabinet](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-cabinet) | [![94.64%](.github/badges/branch-a068980200c36dd4.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 3742/3954 | Тесты пройдены; коммит ветки изменился | [543dacb](https://github.com/Mawak0/microservices-architecture/commit/543dacb43d3769acb76e8584ed2a27adb0c5a285) |
| [feature/staff-observer](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-observer) | [![94.77%](.github/badges/branch-504a5ac9e7b88be5.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 3768/3976 | Тесты пройдены; коммит ветки изменился | [90f3bf0](https://github.com/Mawak0/microservices-architecture/commit/90f3bf0758d501b252d8e8b486fbe30016f3fc63) |
| [feature/staff-retakes](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-retakes) | [![94.74%](.github/badges/branch-e9b6432fbbd7a248.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 3746/3954 | Тесты пройдены; коммит ветки изменился | [b038e6c](https://github.com/Mawak0/microservices-architecture/commit/b038e6c8af6dce1a2de9005b0d76e5224a54e04c) |
| [feature/staff-reviewer](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-reviewer) | [![95.26%](.github/badges/branch-7068740f025b61bd.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47753666484) | 4042/4243 | Тесты пройдены; коммит ветки изменился | [56aff94](https://github.com/Mawak0/microservices-architecture/commit/56aff949aedc60f654a9fe276bc4467a86e00aca) |

Проценты разных веток не суммируются: ветки могут содержать одинаковый код. Таблица обновляется после CI; по нажатию на бейдж открывается запуск измерения.
<!-- branch-coverage:end -->

## Сервисы

| Каталог | Назначение |
|---|---|
| services/materials/ | Комплекты, бланки с QR, печатные PDF |
| services/intake/ | Приём фотографий бланков и доставка ответов на проверку |
| services/review/ | Назначения проверяющим, вердикты, апелляции и квота |

В каждом каталоге находятся исходники, тесты, контракты и собственный README.
Сервисы используют .NET 8, C# 12, ASP.NET Core и SQLite.
Снимки бизнес-правил и источник Figma находятся в docs/event-storming/.
Первоначальные общие договорённости сохранены в legacy/contract-baseline/.

## Проверка

Из корня репозитория для каждого сервиса выполните npm ci --prefix services/<service>,
затем node tools/review-ci.mjs <service>, где <service> — materials, intake или review.
Команды запуска API и подробная конфигурация приведены в README соответствующего сервиса.
HTTP-контракты и события находятся в services/<service>/contracts/;
предметные правила — в SERVICE.md и CONTRACTS.md.
