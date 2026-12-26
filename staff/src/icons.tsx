const paths = {
  observer: 'M8 6l1.5-2h5L16 6h4a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2V8a2 2 0 012-2z M16 13a4 4 0 11-8 0 4 4 0 018 0',
  print: 'M6 8V3h12v5M6 17H3V8h18v9h-3M6 14h12v7H6zM17 11h1',
  checker: 'M6 4H4v17h16V4h-2M9 3h6v4H9zM8 14l3 3 5-6',
  admin: 'M4 20v-6m0-4V4m8 16V9m0-4V4m8 16v-3m0-4V4M2 12h4m4-5h4m4 8h4',
  upload: 'M12 16V3m-5 5 5-5 5 5M3 15v5h18v-5',
  exit: 'M10 4H4v16h6M9 12h12m-5-5 5 5-5 5',
  journal: 'M5 5H3v16h16V5h-2M8 3h6v4H8zM8 12h6m-6 4h6',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  stop: 'M6 6h12v12H6z',
  refresh: 'M20 5v6h-6m6 0a8 8 0 10-1 6',
  settings: 'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0m7 10a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0',
  qr: 'M3 3h6v6H3zM15 3h6v6h-6zM3 15h6v6H3zM15 15h2v2m4-2v1m-6 4v1m5-1h1v1',
};

export function Icon({ name }: { name: string }) {
  if (!(name in paths)) return null;
  return <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name as keyof typeof paths]}/>
  </svg>;
}

export function Mark() {
  return <svg aria-hidden="true" width="32" height="32" viewBox="0 0 32 32" fill="currentColor">
    <rect width="32" height="32" rx="8"/>
    <path d="M7 23 14 8h4l7 15h-4l-5-11-5 11Z" fill="white"/>
    <circle cx="16" cy="21" r="2" fill="#9bdeca"/>
  </svg>;
}

export function Sheet({ review = false }: { review?: boolean }) {
  return <svg className="sheet" aria-hidden="true" viewBox="0 0 176 132" fill="none" strokeLinecap="round" strokeLinejoin="round">
    <g transform="rotate(8 88 66)">
      <rect x="57" y="21" width="76" height="97" rx="7" fill="#e1ede8" stroke="#bfd8cf" strokeWidth="1.5"/>
    </g>
    <g transform="rotate(-7 88 66)">
      <rect x="47" y="13" width="77" height="99" rx="6" fill="white" stroke="#303b37" strokeWidth="2.5"/>
      <path d="M59 30h19m-19 8h12M59 55h53M59 64h38M59 95h51" stroke="#bdc5c1" strokeWidth="3"/>
      <path d="M93 25h6v6h-6zM106 25h6v6h-6zM93 38h6v6h-6zM105 37v3h3m4-3v1m-1 6h1m-7 0h1" stroke="#303b37" strokeWidth="2.5"/>
      <path d="M65 80q5-10 8-3 1 4-10 11l10-1m6-4 9-1m-4-4-1 9m11-7q13-4 3 4 11 1-3 8" stroke="#43816d" strokeWidth="2.5"/>
    </g>
    {review ? <path d="m105 92 11 11 23-26" stroke="#32755f" strokeWidth="7"/> :
      <path d="M25 42V28q0-5 5-5h13m90 0h13q5 0 5 5v14M25 89v14q0 5 5 5h13m90 0h13q5 0 5-5V89" stroke="#43816d" strokeWidth="3.5"/>}
  </svg>;
}
