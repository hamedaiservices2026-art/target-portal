// The five sign-in page backgrounds. The admin picks one (Settings > Sign-in page);
// every user then sees it. Pure SVG, so it scales to any screen and loads instantly.
// The decoration sits on the left; the sign-in card sits on the right (see styles.css).
import { portalLogo, type TextKey } from '../i18n';

// No logo ships with the code: the one the admin uploads (Settings › Sign-in page) is used.
export const BACKGROUND_IDS = [1, 2, 3, 4, 5] as const;
export type BackgroundId = (typeof BACKGROUND_IDS)[number];

export const BACKGROUND_NAME: Record<BackgroundId, TextKey> = {
  1: 'loginBg1', 2: 'loginBg2', 3: 'loginBg3', 4: 'loginBg4', 5: 'loginBg5',
};
export const BACKGROUND_TAGLINE: Record<BackgroundId, TextKey> = {
  1: 'loginTag1', 2: 'loginTag2', 3: 'loginTag3', 4: 'loginTag4', 5: 'loginTag5',
};

const RED = '#E32934';
const BLUE = '#004B93';

/** The logo in a white disc, centred on (cx, cy). */
function Badge({ cx, cy, r }: { cx: number; cy: number; r: number }) {
  const s = r * 1.62;
  return (
    <g>
      <circle cx={cx} cy={cy + 6} r={r} fill="rgba(0,0,0,.25)" />
      <circle cx={cx} cy={cy} r={r} fill="#fff" />
      {portalLogo() && <image href={portalLogo()!} x={cx - s / 2} y={cy - (s * 0.86) / 2} width={s} height={s * 0.86} preserveAspectRatio="xMidYMid meet" />}
    </g>
  );
}

function Bullseye() {
  const rings: [number, number][] = [[120, 0.5], [200, 0.35], [290, 0.25], [390, 0.16], [500, 0.1], [620, 0.06]];
  return (
    <>
      <defs>
        <radialGradient id="lb1" cx="30%" cy="50%" r="80%">
          <stop offset="0" stop-color="#0a5fc0" /><stop offset=".35" stop-color={BLUE} /><stop offset="1" stop-color="#001f4d" />
        </radialGradient>
      </defs>
      <rect width="1440" height="900" fill="url(#lb1)" />
      {rings.map(([r, o]) => <circle key={r} cx="430" cy="450" r={r} fill="none" stroke={`rgba(255,255,255,${o})`} stroke-width={r === 120 ? 3 : 2} />)}
      {([[120, '100%'], [200, '90%'], [290, '75%'], [390, '50%']] as const).map(([r, p]) => (
        <text key={p} x={430 + r + 8} y="446" fill="rgba(255,255,255,.55)" font-size="13">{p}</text>
      ))}
      <path d="M900 140 L545 392" stroke="#fff" stroke-width="4" />
      <path d="M535 398 l30 -2 -12 -20z" fill="#fff" />
      <path d="M900 140 l26 -28 M900 140 l38 -6" stroke={RED} stroke-width="6" />
      <Badge cx={430} cy={450} r={110} />
    </>
  );
}

function Skyline() {
  const bars = Array.from({ length: 12 }, (_, i) => 120 + i * 40 + (i % 3 === 0 ? 20 : 0));
  return (
    <>
      <defs>
        <linearGradient id="lb2" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#00306b" /><stop offset=".55" stop-color={BLUE} /><stop offset="1" stop-color="#0a6fd6" />
        </linearGradient>
      </defs>
      <rect width="1440" height="900" fill="url(#lb2)" />
      {bars.map((h, i) => (
        <rect key={i} x={40 + i * 66} y={900 - h} width="44" height={h} rx="6" fill={i === 11 ? RED : `rgba(255,255,255,${(0.12 + i * 0.035).toFixed(2)})`} />
      ))}
      <polyline points={bars.map((h, i) => `${62 + i * 66},${900 - h - 30}`).join(' ')} fill="none" stroke="#fff" stroke-width="4" stroke-dasharray="2 10" stroke-linecap="round" />
      <line x1="0" y1="250" x2="860" y2="250" stroke="rgba(255,255,255,.5)" stroke-dasharray="10 8" stroke-width="2" />
      <path d="M808 230 v-70 l44 16 -44 16" fill={RED} stroke="#fff" stroke-width="3" />
    </>
  );
}

function Gauge() {
  const cx = 470, cy = 560, r = 300;
  const pt = (pct: number, rr = r) => {
    const a = Math.PI - (pct / 120) * Math.PI;
    return [cx + rr * Math.cos(a), cy - rr * Math.sin(a)] as const;
  };
  const arc = (from: number, to: number) => {
    const [x0, y0] = pt(from); const [x1, y1] = pt(to);
    return `M${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  };
  return (
    <>
      <defs>
        <linearGradient id="lb3" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#001a40" /><stop offset="1" stop-color="#003a80" /></linearGradient>
      </defs>
      <rect width="1440" height="900" fill="url(#lb3)" />
      <path d={arc(0, 120)} stroke="rgba(255,255,255,.12)" stroke-width="40" fill="none" />
      <path d={arc(0, 100)} stroke={RED} stroke-width="40" fill="none" stroke-linecap="round" />
      <path d={arc(100, 110)} stroke="#fff" stroke-width="40" fill="none" />
      {[0, 25, 50, 75, 100, 120].map((p) => {
        const [x, y] = pt(p, r + 50);
        return <text key={p} x={x.toFixed(0)} y={y.toFixed(0)} fill="rgba(255,255,255,.7)" font-size="16" text-anchor="middle">{p}%</text>;
      })}
      <Badge cx={cx} cy={cy - 20} r={105} />
    </>
  );
}

/** Deterministic "random" so the bubbles do not jump between renders. */
function bubbles() {
  let seed = 4;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  return Array.from({ length: 150 }, () => {
    const t = rnd();
    return { x: 80 + t * 640 + (rnd() - 0.5) * 80, y: 860 - t * t * 700 + (rnd() - 0.5) * 60, r: 3 + rnd() * 16 * (1 - t * 0.6), o: 0.08 + rnd() * 0.25 };
  });
}
const BUBBLES = bubbles();

function Fizz() {
  return (
    <>
      <defs>
        <linearGradient id="lb4" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#002b63" /><stop offset=".6" stop-color={BLUE} /><stop offset="1" stop-color="#1a74d0" /></linearGradient>
      </defs>
      <rect width="1440" height="900" fill="url(#lb4)" />
      {BUBBLES.map((b, i) => <circle key={i} cx={b.x.toFixed(0)} cy={b.y.toFixed(0)} r={b.r.toFixed(1)} fill={`rgba(255,255,255,${b.o.toFixed(2)})`} stroke="rgba(255,255,255,.5)" stroke-width="1" />)}
      <circle cx="770" cy="200" r="100" fill="none" stroke="rgba(255,255,255,.35)" stroke-width="2" stroke-dasharray="6 8" />
      <Badge cx={770} cy={200} r={70} />
    </>
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function Wave() {
  const pts = MONTHS.map((_, i) => [80 + i * 66, 640 - 140 * Math.sin((i / 11) * Math.PI * 0.9) - i * 14] as const);
  const line = pts.map(([x, y]) => `${x},${y.toFixed(0)}`).join(' ');
  return (
    <>
      <rect width="1440" height="900" fill={BLUE} />
      <path d="M0 0H1440V300C1000 220 600 420 0 330Z" fill={RED} />
      <path d="M0 330C600 420 1000 220 1440 300V340C1000 270 600 470 0 380Z" fill="#fff" />
      <polyline points={line} fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" opacity=".35" />
      <polyline points={line} fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" />
      {pts.map(([x, y], i) => {
        const last = i === MONTHS.length - 1;
        return (
          <g key={i}>
            <circle cx={x} cy={y.toFixed(0)} r={last ? 16 : 11} fill={last ? RED : '#fff'} stroke={last ? '#fff' : BLUE} stroke-width="4" />
            {!last && <path d={`M${x - 5} ${y.toFixed(0)} l4 4 7 -8`} stroke={BLUE} stroke-width="2.5" fill="none" />}
            <text x={x} y={(y + 40).toFixed(0)} text-anchor="middle" fill="#fff" font-size="14" font-weight="600">{MONTHS[i]}</text>
          </g>
        );
      })}
    </>
  );
}

const ART: Record<BackgroundId, () => preact.JSX.Element> = { 1: Bullseye, 2: Skyline, 3: Gauge, 4: Fizz, 5: Wave };

export function asBackground(n: unknown): BackgroundId {
  return (BACKGROUND_IDS as readonly unknown[]).includes(n) ? (n as BackgroundId) : 1;
}

/** What the admin picked: a built-in design (1-5) or the id of an uploaded image. */
export type LookBg = BackgroundId | string;
export function asLook(n: unknown): LookBg {
  return typeof n === 'string' && /^[a-z0-9]{6,24}$/.test(n) ? n : asBackground(n);
}
export const imageUrl = (id: string) => `/api/login-image/${encodeURIComponent(id)}`;

/** A built-in design, or an uploaded image filling the area. */
export function LookArt({ bg, class: cls }: { bg: LookBg; class?: string }) {
  if (typeof bg === 'string') {
    return <div class={cls ?? 'login-art'} data-testid="login-bg-image" style={{ backgroundImage: `url("${imageUrl(bg)}")`, backgroundSize: 'cover', backgroundPosition: 'center' }} aria-hidden="true" />;
  }
  return <LoginBackdrop id={bg} class={cls} />;
}

/** The full-screen artwork. `slice` fills any screen shape; the left part is always shown. */
export function LoginBackdrop({ id, class: cls }: { id: BackgroundId; class?: string }) {
  const Art = ART[id];
  return (
    <svg class={cls ?? 'login-art'} viewBox="0 0 1440 900" preserveAspectRatio="xMinYMid slice" aria-hidden="true" font-family="system-ui, sans-serif" data-testid={`login-bg-${id}`}>
      <Art />
    </svg>
  );
}
