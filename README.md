# Олимпиадная платформа

<!-- branch-coverage:start -->
## Покрытие по веткам

Покрытие исполняемых строк .NET-кода, включая все сборки сервиса и API. JavaScript-стенд и тестовые сборки не входят в процент.

| Ветка | Покрытие | Строки | Проверка | Коммит |
| --- | --- | ---: | --- | --- |
| [main](https://github.com/Mawak0/microservices-architecture/tree/main) | [![94.99%](.github/badges/branch-0d6e4079e36703eb.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 2463/2593 | Тесты пройдены | [abe5b59](https://github.com/Mawak0/microservices-architecture/commit/abe5b599ae0643c766e1a55a38dc4eb293149876) |
| [feature/durable-sagas](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fdurable-sagas) | [![94.89%](.github/badges/branch-8e53671bdb125cb8.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 3007/3169 | Тесты пройдены | [473ce9d](https://github.com/Mawak0/microservices-architecture/commit/473ce9d8ea85970e2492ad5443b181c92a801905) |
| [feature/integrated-storage-stand](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fintegrated-storage-stand) | [![94.61%](.github/badges/branch-9dbe287464c35be2.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 3037/3210 | Тесты пройдены | [2abe52e](https://github.com/Mawak0/microservices-architecture/commit/2abe52ec544acd39cae61e1ff9310f21e3eb010a) |
| [feature/postgres-storage](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fpostgres-storage) | [![94.95%](.github/badges/branch-5dddf7ddd83ec86e.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 2387/2514 | Тесты пройдены | [061b437](https://github.com/Mawak0/microservices-architecture/commit/061b4373e198810ea599f7793f31ed0078b1c295) |
| [feature/s3-storage](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fs3-storage) | [![94.11%](.github/badges/branch-a2967582acd4fc5d.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 2491/2647 | Тесты пройдены | [308ccb3](https://github.com/Mawak0/microservices-architecture/commit/308ccb31c4d2ac763c3d9822996d5966534a0748) |
| [feature/staff-api-cache](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-api-cache) | [![94.70%](.github/badges/branch-d894d940fa30638d.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 3304/3489 | Тесты пройдены | [6deb5b8](https://github.com/Mawak0/microservices-architecture/commit/6deb5b8514864ff08738144cfeed1890640e44f7) |
| [feature/staff-cabinet](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-cabinet) | [![94.50%](.github/badges/branch-a068980200c36dd4.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 3725/3942 | Тесты пройдены | [bdf2466](https://github.com/Mawak0/microservices-architecture/commit/bdf2466e0fd4b3df387d2a767b0d0abf4e583f59) |
| [feature/staff-observer](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-observer) | [![94.58%](.github/badges/branch-504a5ac9e7b88be5.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 3749/3964 | Тесты пройдены | [c20dc6b](https://github.com/Mawak0/microservices-architecture/commit/c20dc6b433a90e44dc10518dc07ba2bdd18ea35d) |
| [feature/staff-retakes](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-retakes) | [![94.52%](.github/badges/branch-e9b6432fbbd7a248.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 3726/3942 | Тесты пройдены | [2d41422](https://github.com/Mawak0/microservices-architecture/commit/2d41422eea57ee8b4aa3deaec2115d2c98b736e6) |
| [feature/staff-reviewer](https://github.com/Mawak0/microservices-architecture/tree/feature%2Fstaff-reviewer) | [![95.04%](.github/badges/branch-7068740f025b61bd.svg)](https://github.com/Mawak0/microservices-architecture/actions/runs/47654517125) | 4021/4231 | Тесты пройдены | [09f01b5](https://github.com/Mawak0/microservices-architecture/commit/09f01b50d2cf0743a4399a4a680f8880aba6cb37) |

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
