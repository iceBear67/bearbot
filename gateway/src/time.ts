const pad = (n: number): string => String(n).padStart(2, "0");

export const localDate = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
export const clock = (date: Date): string => `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
export const localDateTime = (date: Date): string => `${localDate(date)} ${clock(date)}`;

export function isoLocal(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const abs = Math.abs(offsetMin);
  return `${localDate(date)}T${clock(date)}${offsetMin >= 0 ? "+" : "-"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function endOfLocalDay(name: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(name);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime() : null;
}

export function raceTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => T, unref = true): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (e) {
        reject(e);
      }
    }, ms);
    if (unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
