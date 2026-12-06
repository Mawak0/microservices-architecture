import type { Job } from '../queue';
import type { StaffClient } from '../ports';
import { message } from '../messages';
import { useQuery } from '../query';
import type { Check } from './work';

export function retakeCheckId(path: string) {
  const match = path.match(/^\/checks\/([a-zA-Z0-9_-]+)\/retakes(?:\/[a-zA-Z0-9_-]+\/(?:approve|cancel))?$/);
  return match?.[1];
}

export function retakeJobs(jobs: Job[], gameId: string, checker?: boolean) {
  return jobs.filter(job => job.service === 'review' && job.gameId === gameId &&
    (checker === undefined || !!job.token === checker) && retakeCheckId(job.path));
}

export function pending(job: Job) {
  return job.state === 'queued' || job.state === 'accepted';
}

const states: Record<string, string> = {
  pending: 'ожидает проверки',
  checking: 'на проверке',
  checked: 'проверено',
  'appeal-pending': 'ожидает апелляции',
  'appeal-checking': 'на апелляции',
  'awaiting-retake': 'пересъёмка уже запрошена',
};

function Conflict({ api, job, online, open }: {
  api: StaffClient; job: Job; online: boolean; open?: (id: string) => void;
}) {
  const id = retakeCheckId(job.path)!;
  const current = useQuery(signal => api.read<Check>('review', '/checks/' + encodeURIComponent(id), signal),
    [api, job.key, online]);
  const check = current.error == null && current.data?.id === id ? current.data : undefined;
  return <li>
    <div role="alert">
      <strong>{job.label}: действие отклонено.</strong> {message(job.error)}
      {check ? <p>Актуальное дело: задача {check.taskNumber}, версия снимка {check.imageVersion}, ревизия {check.revision}.
        {' '}{states[check.status] ?? check.status}.</p> :
        <p>{current.error ? 'Не удалось загрузить актуальное дело.' : 'Уточняем состояние дела…'}</p>}
    </div>
    {open && <button className="quiet" onClick={() => open(id)}>Открыть актуальное дело</button>}
    {current.error != null && <button className="quiet" disabled={!online} onClick={current.reload}>Обновить состояние дела</button>}
  </li>;
}

/** Failed retake operations remain visible even if another card is already open. */
export function RetakeConflicts({ api, jobs, online, open }: {
  api: StaffClient; jobs: Job[]; online: boolean; open?: (id: string) => void;
}) {
  const conflicts = jobs.filter(job => job.state === 'conflict');
  if (!conflicts.length) return null;
  return <ul className="records">{conflicts.map(job =>
    <Conflict key={job.key} api={api} job={job} online={online} open={open}/>)}</ul>;
}
