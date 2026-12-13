const paths = {
  inbox: 'M12 3v10m-4-4 4 4 4-4M5 7l-2 8v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4l-2-8M3 15h5l1.5 2h5l1.5-2h5',
  send: 'm3 10 18-7-7 18-3-8-8-3Zm8 3L21 3',
  failed: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9l6 6m0-6-6 6',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  confirmed: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12l3 3 5-6',
  tip: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v5m0-9v.5',
  copy: 'M8 10a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2Zm-5 5V5a2 2 0 0 1 2-2h10',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  check: 'm5 12 4 4 10-10',
  switch: 'M3 7h16m-4-4 4 4-4 4M21 17H5m4-4-4 4 4 4',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  home: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  users:
    'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM3 20a7 6 0 0 1 14 0M17 5a3.5 3.5 0 0 1 0 6.5m2 3A6 6 0 0 1 22 20',
  message: 'M4 4h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H9l-5 3v-3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm3 5h10M7 13h6',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  settings:
    'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm7 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
};
export type SymbolName = keyof typeof paths;
export function Icon({ name, size = 18 }: { name: SymbolName; size?: number }) {
  return (
    <svg
      className="icon"
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
