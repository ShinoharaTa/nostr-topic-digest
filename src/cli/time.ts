/**
 * 「2026-11-29 08:00」の形の時刻を、動かしているマシンの時間帯で読んで unix 時刻(秒)にする。
 * 日付と時刻のあいだは空白か T。読めなければ null。
 */
export function parseLocalTime(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(text.trim());
  if (match === null) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(year, month - 1, day, hour, minute);
  // 13 月や 32 日は Date が繰り上げてしまうので、読んだ値と同じ日時になったかを確かめる。
  const same =
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day &&
    date.getHours() === hour &&
    date.getMinutes() === minute;
  return same ? Math.floor(date.getTime() / 1000) : null;
}
