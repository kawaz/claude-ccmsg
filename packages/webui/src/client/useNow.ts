// 相対時間表示 ("3h10m" 等) の粗更新用 hook。
// 相対時間は分単位で十分なため 3 分おきに epoch ms を更新し、毎秒の再描画コストを避ける。
import { useEffect, useState } from "preact/hooks";

export const NOW_REFRESH_MS = 3 * 60 * 1000;

export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), NOW_REFRESH_MS);
    return () => clearInterval(id);
  }, []);
  return now;
}
