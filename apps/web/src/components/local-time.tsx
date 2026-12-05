'use client';

import { useEffect, useState } from 'react';

function formatUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export function LocalTime({ iso }: { iso: string }) {
  const [label, setLabel] = useState(() => formatUtc(iso));

  useEffect(() => {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      setLabel(d.toLocaleString());
    }
  }, [iso]);

  return <time dateTime={iso}>{label}</time>;
}
