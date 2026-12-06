# Олимпиадная платформа

<!-- branch-coverage:start -->
## Покрытие по веткам

Покрытие исполняемых строк .NET-кода, включая все сборки сервиса и API. JavaScript-стенд и тестовые сборки не входят в процент.

| Ветка | Покрытие | Строки | Проверка | Коммит |
| --- | --- | ---: | --- | --- |
| [main](https://github.com/Mawak0/microservices-architecture/tree/main) | [![94.99%](.github/badges/branch-0d6e4079e36703eb.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 2463/2593 | Тесты пройдены | [35dc186](https://github.com/Mawak0/microservices-architecture/commit/35dc1860f9fb98f8a52d456366219d2cc67c56b6) |
| [feature/durable-sagas](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fdurable-sagas) | [![94.73%](.github/badges/branch-8e53671bdb125cb8.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 2983/3149 | Тесты пройдены | [6298e66](https://github.com/Mawak0/microservices-architecture/commit/6298e664a8d6e88d7dbec57046f394ec15e6a7f5) |
| [feature/integrated-storage-stand](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fintegrated-storage-stand) | [![94.39%](.github/badges/branch-9dbe287464c35be2.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 3012/3191 | Тесты пройдены | [ccdf930](https://github.com/Mawak0/microservices-architecture/commit/ccdf930eaa2d8f50a7d0a734e189813586b3c990) |
| [feature/postgres-storage](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fpostgres-storage) | [![94.75%](.github/badges/branch-5dddf7ddd83ec86e.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 2382/2514 | Тесты пройдены | [061b437](https://github.com/Mawak0/microservices-architecture/commit/061b4373e198810ea599f7793f31ed0078b1c295) |
| [feature/s3-storage](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fs3-storage) | [![94.18%](.github/badges/branch-a2967582acd4fc5d.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 2493/2647 | Тесты пройдены | [308ccb3](https://github.com/Mawak0/microservices-architecture/commit/308ccb31c4d2ac763c3d9822996d5966534a0748) |
| [feature/staff-api-cache](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-api-cache) | [![94.73%](.github/badges/branch-d894d940fa30638d.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 3287/3470 | Тесты пройдены | [f3852f0](https://github.com/Mawak0/microservices-architecture/commit/f3852f0905834a373dd2e3113169aa4371260b70) |
| [feature/staff-cabinet](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-cabinet) | [![94.09%](.github/badges/branch-a068980200c36dd4.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 3566/3790 | Тесты пройдены | [a6ce860](https://github.com/Mawak0/microservices-architecture/commit/a6ce8603ffefd1a91ed5c780ce9d53851a2ab384) |
| [feature/staff-observer](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-observer) | [![94.12%](.github/badges/branch-504a5ac9e7b88be5.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 3588/3812 | Тесты пройдены | [7805efc](https://github.com/Mawak0/microservices-architecture/commit/7805efca25104aba2fd01279107cd15ecf014553) |
| [feature/staff-retakes](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-retakes) | [![94.44%](.github/badges/branch-e9b6432fbbd7a248.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 3700/3918 | Тесты пройдены | [bc538d4](https://github.com/Mawak0/microservices-architecture/commit/bc538d4e572bdecc0bf79aafdbbe47f6e39da72b) |
| [feature/staff-reviewer](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-reviewer) | [![94.94%](.github/badges/branch-7068740f025b61bd.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47645461681) | 4017/4231 | Тесты пройдены | [5157f02](https://github.com/Mawak0/microservices-architecture/commit/5157f02f4a87fb46607d319e65ab3d180ab07733) |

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
