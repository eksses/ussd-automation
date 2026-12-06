import { useMemo } from 'react';
import QRCode from 'qrcode';

/**
 * Pure React inline SVG QR renderer (zero innerHTML, zero external network requests).
 */
export function QrSvg({ value, size = 184 }) {
  const matrix = useMemo(() => {
    if (!value) return null;
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const count = qr.modules.size;
      const cells = [];
      for (let r = 0; r < count; r += 1) {
        for (let c = 0; c < count; c += 1) {
          if (qr.modules.get(r, c)) cells.push([c, r]);
        }
      }
      return { count, cells };
    } catch {
      return null;
    }
  }, [value]);

  if (!matrix) return null;

  const pad = 2;
  const viewSize = matrix.count + pad * 2;
  return (
    <div className="inline-flex p-2.5 rounded-2xl bg-white border border-slate-200 shadow-2xs">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${viewSize} ${viewSize}`}
        role="img"
        aria-label="Gateway pairing QR code"
        shapeRendering="crispEdges"
      >
        <rect width={viewSize} height={viewSize} fill="#ffffff" />
        {matrix.cells.map(([x, y]) => (
          <rect key={`${x}-${y}`} x={x + pad} y={y + pad} width={1} height={1} fill="#0f172a" />
        ))}
      </svg>
    </div>
  );
}
