/** A Code-39-style bar pattern drawn from the AWB. Visual only (it isn't meant to be scanned). */
export function Barcode({ value }: { value: string }) {
  const bars: { x: number; w: number }[] = [];
  let x = 0;
  const push = (w: number, dark: boolean) => {
    if (dark) bars.push({ x, w });
    x += w;
  };
  push(2, true);
  push(1, false);
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    for (let i = 0; i < 5; i++) {
      const bit = (code >> i) & 1;
      push(bit ? 3 : 1, true);
      push((code >> (i + 1)) & 1 ? 2 : 1, false);
    }
    push(1, false);
  }
  push(2, true);
  return (
    <svg className="barcode" viewBox={`0 0 ${x} 40`} preserveAspectRatio="none" role="img" aria-label={`Barcode for ${value}`}>
      {bars.map((b, i) => (
        <rect key={i} x={b.x} y={0} width={b.w} height={40} fill="#14213d" />
      ))}
    </svg>
  );
}
