import { ApiError } from './api';

const errors: Record<string, string> = {
  UNAUTHENTICATED: 'Войдите в кабинет, чтобы продолжить.',
  FORBIDDEN: 'Для этого действия нужна другая роль.',
  GAME_ACCESS_DENIED: 'Доступ к этой игре изменился. Сохранённые действия ожидают восстановления доступа.',
  ASSIGNMENT_ACTION_PENDING: 'Решение по этому назначению уже сохранено в очереди.',
  RETAKE_ALREADY_STORED: 'Новый снимок уже принят. Отмена невозможна.',
  KIT_NOT_READY: 'Не во всех играх выпущен комплект команды. Подготовьте недостающие комплекты.',
  INVALID_PROGRAMME: 'Проверьте программу турнира и привязку команды к играм.',
  PRINT_LIMIT: 'Слишком большой комплект. Скачайте материалы по играм.',
  SESSION_CHANGED: 'Учётная запись изменилась. Обновите страницу.',
  STALE_DRAFT: 'Снимок изменился в другой вкладке. Восстановите актуальный черновик.',
  IDEMPOTENCY_KEY_REUSED: 'Ключ действия уже используется для другого запроса.',
  QR_UNREADABLE: 'QR не читается. Переснимите бланк.',
  QR_MISMATCH: 'На снимке QR другого бланка.',
  INVALID_QR: 'QR не найден в реестре выбранной игры.',
  PDF_ANSWER_SHEET_OVERFLOW: 'Бланк не помещается на один лист. Проверьте шаблон печати.',
  INVALID_IMAGE: 'Не удалось прочитать фотографию. Снимите заново.',
  CAMERA_NOT_READY: 'Камера ещё не готова. Повторите съёмку.',
  NOT_FOUND: 'Данные больше недоступны. Обновите список.',
  TEAM_NOT_ADMITTED: 'Команда не допущена к игре.',
  BLANK_ALREADY_ACCEPTED: 'Бланк уже принят или отправляется.',
  INTAKE_CLOSED: 'Приём по этой игре закрыт.',
  RETAKE_APPROVAL_REQUIRED: 'Для пересъёмки нужно разрешение администратора.',
  RETAKE_CONFLICT: 'Запрос пересъёмки изменился. Обновите список.',
  RETAKE_NOT_AVAILABLE: 'Запрос пересъёмки больше недоступен. Обновите список.',
  RETAKE_VERSION_CONFLICT: 'Версия снимка уже изменилась. Обновите дело.',
  IMAGE_VERSION_CONFLICT: 'Версия снимка уже изменилась. Обновите дело.',
  RETAKE_ALREADY_REQUESTED: 'Пересъёмка уже запрошена для этого бланка.',
  REVIEW_FINALIZED: 'Проверка игры уже завершена.',
  VERDICT_UNCHANGED: 'Выбранный вердикт совпадает с последним решением. Откройте актуальное дело.',
  REVISION_CONFLICT: 'Вердикт уже изменился. Откройте дело заново.',
  ASSIGNMENT_EXPIRED: 'Срок назначения истёк. Получите актуальную карточку.',
  STALE_ASSIGNMENT: 'Назначение изменилось. Получите актуальную карточку.',
  APPEAL_ALREADY_USED: 'Команда уже обжаловала эту задачу.',
  APPEAL_DEADLINE_PASSED: 'Срок подачи апелляции истёк.',
  APPEAL_QUOTA_EXHAUSTED: 'Квота апелляций исчерпана.',
  APPEAL_NOT_ALLOWED: 'Для этой игры апелляции недоступны.',
};

export function message(error: unknown) {
  const code = error instanceof ApiError ? error.code : typeof error === 'string' ? error : undefined;
  return code ? errors[code] ?? ('Сервер вернул ошибку ' + code) : 'Проверьте подключение и повторите действие.';
}
