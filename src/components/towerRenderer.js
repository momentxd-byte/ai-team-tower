import {
  STATUS_META,
  ACK_META,
  evaluateStallStatus,
  formatRelativeTime,
  formatTimestampTpe,
  formatShortSha
} from '../data/statusRules.js';
import { deriveRooftopStatus } from '../data/centralStatus.js';

/**
 * Architectural color palettes per room & theme (daylight vs twilight night-shift).
 */
const ROOM_PALETTES = {
  light: {
    penthouse: { wall: '#f6f1e7', side: '#e7dfd0', floor: '#d6bfa0', plank: '#c5ab89', desk: '#7c5132', accent: '#b7791f' },
    command: { wall: '#eaf2f8', side: '#d7e5f0', floor: '#cfdbe6', plank: '#bcccd9', desk: '#334e68', accent: '#0284c7' },
    engineering: { wall: '#ebf4f2', side: '#d7e9e5', floor: '#cddbd8', plank: '#b8cac6', desk: '#2f4550', accent: '#0f766e' },
    studio: { wall: '#faf3ec', side: '#eee2d4', floor: '#e3d5c3', plank: '#d4c2ac', desk: '#9c6b43', accent: '#d97706' },
    review: { wall: '#eef2f6', side: '#dce4ec', floor: '#d3dbe3', plank: '#c0cbd6', desk: '#3b4c5e', accent: '#0d9488' },
    advisory: { wall: '#ecf3f8', side: '#d9e7f1', floor: '#d2dde6', plank: '#becdd9', desk: '#435568', accent: '#0369a1' },
    bunker: { wall: '#e8edf2', side: '#d8e0e8', floor: '#cbd4dd', plank: '#b8c3ce', desk: '#475569', accent: '#64748b' },
    windowSky: '#bfe0f7',
    windowSkyBottom: '#e8f4fc',
    citySilhouette: '#90b3d1',
    ceiling: '#dde5ee'
  },
  dark: {
    penthouse: { wall: '#222b38', side: '#19212c', floor: '#382d23', plank: '#2c221a', desk: '#5e3d24', accent: '#e0a94b' },
    command: { wall: '#172638', side: '#111d2c', floor: '#1d2b3c', plank: '#162231', desk: '#283d54', accent: '#38bdf8' },
    engineering: { wall: '#14262c', side: '#0f1e23', floor: '#1a2c31', plank: '#132226', desk: '#243a42', accent: '#2dd4bf' },
    studio: { wall: '#242630', side: '#1b1d26', floor: '#322b25', plank: '#27211c', desk: '#694a30', accent: '#f59e0b' },
    review: { wall: '#1a2533', side: '#131c27', floor: '#202b38', plank: '#18212c', desk: '#2f3f52', accent: '#34d399' },
    advisory: { wall: '#162434', side: '#101b28', floor: '#1c2a3a', plank: '#15202e', desk: '#2a3c50', accent: '#38bdf8' },
    bunker: { wall: '#18212c', side: '#121922', floor: '#1e2733', plank: '#171f29', desk: '#334155', accent: '#94a3b8' },
    windowSky: '#0b1628',
    windowSkyBottom: '#162944',
    citySilhouette: '#08101c',
    ceiling: '#111a27'
  }
};

const AVATAR_STYLES = {
  boss: { hair: '#1e293b', skin: '#f3cfb3', outfit: '#1f364d', tie: '#d97706', hairStyle: 'short' },
  dot: { hair: '#0f172a', skin: '#f5d5bc', outfit: '#0284c7', tie: '#e0f2fe', hairStyle: 'headset' },
  antigravity: { hair: '#1e293b', skin: '#f2ccb0', outfit: '#0f766e', tie: '#99f6e4', hairStyle: 'hoodie' },
  muse: { hair: '#3b2417', skin: '#f7d9c4', outfit: '#c2410c', tie: '#fde68a', hairStyle: 'bob' },
  chatgpt: { hair: '#334155', skin: '#f3cfb3', outfit: '#15803d', tie: '#dcfce7', hairStyle: 'glasses' },
  helium: { hair: '#1e3a5f', skin: '#f5d5bc', outfit: '#0369a1', tie: '#bae6fd', hairStyle: 'parted' },
  grok: { hair: '#27272a', skin: '#ecc3a5', outfit: '#475569', tie: '#cbd5e1', hairStyle: 'spiky' }
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderWindowBackdrop(pal, isDark, floorNum) {
  const starLights = isDark
    ? `<circle cx="130" cy="24" r="1" fill="#fde68a" opacity="0.8"/>
       <circle cx="158" cy="19" r="0.9" fill="#e2e8f0" opacity="0.7"/>
       <circle cx="204" cy="22" r="1" fill="#bae6fd" opacity="0.8"/>
       <rect x="122" y="38" width="3" height="3" fill="#fcd34d" opacity="0.7"/>
       <rect x="148" y="34" width="3" height="3" fill="#38bdf8" opacity="0.65"/>
       <rect x="195" y="39" width="3" height="3" fill="#fcd34d" opacity="0.75"/>`
    : `<ellipse cx="144" cy="24" rx="14" ry="5" fill="#ffffff" opacity="0.75"/>
       <ellipse cx="196" cy="21" rx="11" ry="4" fill="#ffffff" opacity="0.65"/>`;

  return `
    <g class="room-window">
      <rect x="110" y="13" width="116" height="42" rx="3" fill="url(#sky-${floorNum})" stroke="rgba(15,23,42,0.22)" stroke-width="1.2"/>
      <path d="M111 54 L111 39 L126 39 L126 33 L141 33 L141 42 L156 42 L156 30 L175 30 L175 43 L191 43 L191 35 L208 35 L208 45 L225 45 L225 54 Z" fill="${pal.citySilhouette}" opacity="0.65"/>
      ${starLights}
      <line x1="168" y1="13" x2="168" y2="55" stroke="rgba(15,23,42,0.18)" stroke-width="1.2"/>
      <line x1="110" y1="55" x2="226" y2="55" stroke="rgba(255,255,255,0.35)" stroke-width="1.5"/>
    </g>
  `;
}

function renderRoomProps(roomTheme, accent, isDark) {
  switch (roomTheme) {
    case 'penthouse':
      return `
        <!-- Executive credenza, award trophy & lounge plant -->
        <rect x="255" y="45" width="46" height="27" rx="3" fill="#6b4423"/>
        <rect x="258" y="48" width="40" height="8" rx="1.5" fill="#82552f"/>
        <circle cx="278" cy="39" r="5" fill="#d97706"/>
        <rect x="275" y="43" width="6" height="3" fill="#92400e"/>
        <rect x="312" y="55" width="16" height="17" rx="3" fill="#9a6b47"/>
        <path d="M320 55 C312 43 310 38 318 44 C317 34 323 32 323 44 C330 37 332 45 320 55 Z" fill="#15803d"/>
      `;
    case 'command':
      return `
        <!-- Telemetry wall displays -->
        <rect x="248" y="18" width="54" height="30" rx="3" fill="#0f172a" stroke="#38bdf8" stroke-opacity="0.45" stroke-width="1"/>
        <polyline points="254,39 264,31 273,35 284,25 296,29" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round"/>
        <circle cx="256" cy="24" r="2" fill="#34d399"/>
        <circle cx="263" cy="24" r="2" fill="#f59e0b"/>
        <rect x="311" y="46" width="18" height="26" rx="2" fill="#1e293b"/>
        <rect x="314" y="50" width="12" height="3" rx="1" fill="#38bdf8" opacity="0.7"/>
        <rect x="314" y="56" width="12" height="3" rx="1" fill="#34d399" opacity="0.7"/>
      `;
    case 'engineering':
      return `
        <!-- Server rack + whiteboard -->
        <rect x="246" y="18" width="44" height="28" rx="2" fill="${isDark ? '#1e293b' : '#ffffff'}" stroke="rgba(100,116,139,0.4)"/>
        <line x1="252" y1="26" x2="276" y2="26" stroke="${accent}" stroke-width="2" stroke-linecap="round"/>
        <line x1="252" y1="32" x2="282" y2="32" stroke="#64748b" stroke-width="1.5" stroke-linecap="round"/>
        <line x1="252" y1="38" x2="269" y2="38" stroke="#0d9468" stroke-width="1.5" stroke-linecap="round"/>
        <rect x="302" y="25" width="26" height="47" rx="3" fill="#1e293b"/>
        <rect x="306" y="31" width="18" height="4" rx="1" fill="#334155"/>
        <circle cx="321" cy="33" r="1.3" fill="#34d399"/>
        <rect x="306" y="40" width="18" height="4" rx="1" fill="#334155"/>
        <circle cx="321" cy="42" r="1.3" fill="#2dd4bf"/>
        <rect x="306" y="49" width="18" height="4" rx="1" fill="#334155"/>
        <circle cx="321" cy="51" r="1.3" fill="#38bdf8"/>
      `;
    case 'studio':
      return `
        <!-- Design pinboard, coffee corner & potted plant -->
        <rect x="246" y="17" width="48" height="28" rx="2" fill="${isDark ? '#273142' : '#fffdf8'}" stroke="rgba(180,83,9,0.3)"/>
        <rect x="251" y="22" width="14" height="10" rx="1.5" fill="#fb923c" opacity="0.8"/>
        <rect x="268" y="22" width="20" height="10" rx="1.5" fill="#38bdf8" opacity="0.7"/>
        <rect x="251" y="35" width="37" height="5" rx="1.5" fill="#10b981" opacity="0.65"/>
        <!-- Coffee side table -->
        <rect x="298" y="54" width="28" height="18" rx="2" fill="#8b5e3c"/>
        <rect x="306" y="47" width="9" height="7" rx="1.5" fill="#f8fafc"/>
        <path class="coffee-steam" d="M309 45 Q311 41 309 38 M313 45 Q315 41 313 38" fill="none" stroke="#cbd5e1" stroke-width="1.2" stroke-linecap="round"/>
      `;
    case 'review':
      return `
        <!-- Audit checklist board & file cabinet -->
        <rect x="248" y="18" width="44" height="30" rx="2" fill="${isDark ? '#1f2d3d' : '#ffffff'}" stroke="rgba(15,23,42,0.2)"/>
        <path d="M254 27 L257 30 L262 24" fill="none" stroke="#10b981" stroke-width="1.8" stroke-linecap="round"/>
        <line x1="266" y1="27" x2="286" y2="27" stroke="#64748b" stroke-width="1.5"/>
        <path d="M254 37 L257 40 L262 34" fill="none" stroke="#f59e0b" stroke-width="1.8" stroke-linecap="round"/>
        <line x1="266" y1="37" x2="283" y2="37" stroke="#64748b" stroke-width="1.5"/>
        <rect x="304" y="40" width="24" height="32" rx="2" fill="#475569"/>
        <rect x="308" y="45" width="16" height="9" rx="1" fill="#64748b"/>
        <rect x="308" y="58" width="16" height="9" rx="1" fill="#64748b"/>
      `;
    case 'advisory':
      return `
        <!-- Knowledge bookshelf + blueprint poster -->
        <rect x="246" y="19" width="42" height="27" rx="2" fill="#0c4a6e" opacity="0.88"/>
        <circle cx="267" cy="32" r="8" fill="none" stroke="#7dd3fc" stroke-width="1.2" stroke-dasharray="3 2"/>
        <line x1="252" y1="32" x2="282" y2="32" stroke="#7dd3fc" stroke-width="0.9" opacity="0.7"/>
        <rect x="298" y="24" width="30" height="48" rx="2" fill="#5c4033"/>
        <rect x="302" y="29" width="5" height="12" fill="#0284c7"/>
        <rect x="309" y="31" width="5" height="10" fill="#0d9488"/>
        <rect x="316" y="28" width="6" height="13" fill="#d97706"/>
        <rect x="302" y="46" width="7" height="11" fill="#64748b"/>
        <rect x="311" y="48" width="6" height="9" fill="#0369a1"/>
      `;
    default:
      return `
        <!-- Standby bunker locker & tool bench -->
        <rect x="252" y="24" width="34" height="48" rx="2" fill="#475569"/>
        <line x1="269" y1="24" x2="269" y2="72" stroke="#334155" stroke-width="1.4"/>
        <rect x="256" y="30" width="9" height="3" rx="1" fill="#94a3b8"/>
        <rect x="273" y="30" width="9" height="3" rx="1" fill="#94a3b8"/>
        <rect x="296" y="48" width="32" height="24" rx="2" fill="#334155"/>
        <rect x="302" y="39" width="20" height="9" rx="1.5" fill="#1e293b"/>
      `;
  }
}

function renderCharacter(avatarKey, status) {
  const a = AVATAR_STYLES[avatarKey] || AVATAR_STYLES.dot;

  const renderHair = (headCy) => {
    const dy = headCy + 23; // baseline designed for seated headCy = -23
    if (a.hairStyle === 'bob') {
      return `<g transform="translate(0, ${dy})"><path d="M-9 -24 C-10 -34 10 -34 9 -24 L10 -15 C7 -17 6 -20 5 -22 L-5 -22 C-6 -20 -7 -17 -10 -15 Z" fill="${a.hair}"/></g>`;
    }
    if (a.hairStyle === 'headset') {
      return `<g transform="translate(0, ${dy})">
        <path d="M-8 -26 C-8 -33 8 -33 8 -26 Z" fill="${a.hair}"/>
        <path d="M-9 -24 C-9 -34 9 -34 9 -24" fill="none" stroke="#38bdf8" stroke-width="2"/>
        <rect x="-10.5" y="-24" width="3" height="6" rx="1.2" fill="#0284c7"/>
        <rect x="7.5" y="-24" width="3" height="6" rx="1.2" fill="#0284c7"/>
      </g>`;
    }
    if (a.hairStyle === 'glasses') {
      return `<g transform="translate(0, ${dy})">
        <path d="M-8 -26 C-8 -33 8 -33 8 -26 Z" fill="${a.hair}"/>
        <rect x="-6.2" y="-24.2" width="5" height="3.4" rx="1" fill="none" stroke="#0f172a" stroke-width="1.2"/>
        <rect x="1.2" y="-24.2" width="5" height="3.4" rx="1" fill="none" stroke="#0f172a" stroke-width="1.2"/>
        <line x1="-1.2" y1="-22.5" x2="1.2" y2="-22.5" stroke="#0f172a" stroke-width="1.1"/>
      </g>`;
    }
    return `<g transform="translate(0, ${dy})"><path d="M-8.5 -25 C-9 -33 9 -33 8.5 -25 C5 -28 -5 -28 -8.5 -25 Z" fill="${a.hair}"/></g>`;
  };

  if (status === 'working') {
    // Seated cleanly on chair at desk typing toward monitor
    return `
      <g transform="translate(84, 78) scale(1.12)">
        <g class="char-working">
          <!-- Shadow -->
          <ellipse cx="-2" cy="12" rx="13" ry="3.2" fill="rgba(15,23,42,0.18)"/>
          <!-- Office chair -->
          <rect x="-15" y="-17" width="9" height="20" rx="4" fill="#334155"/>
          <rect x="-12" y="1" width="16" height="4" rx="2" fill="#475569"/>
          <rect x="-7" y="5" width="3.5" height="7" fill="#64748b"/>
          <rect x="-12" y="10.5" width="14" height="2.2" rx="1" fill="#475569"/>
          <!-- Body -->
          <rect x="-8" y="-15" width="16" height="18" rx="5" fill="${a.outfit}"/>
          <path d="M-2 -15 L2 -15 L1 -5 L-1 -5 Z" fill="${a.tie}"/>
          <!-- Head -->
          <circle cx="0" cy="-23" r="8.2" fill="${a.skin}"/>
          ${renderHair(-23)}
          <circle cx="3" cy="-22.5" r="1.2" fill="#0f172a"/>
          <!-- Typing arms reaching toward keyboard -->
          <rect class="typing-hand-l" x="5" y="-10" width="13" height="3.8" rx="1.9" fill="${a.skin}"/>
          <rect class="typing-hand-r" x="7" y="-5.5" width="12" height="3.8" rx="1.9" fill="${a.skin}"/>
        </g>
      </g>
    `;
  }

  if (
    status === 'idle' ||
    status === 'acked' ||
    status === 'awaiting_approval' ||
    status === 'awaiting_review' ||
    status === 'pending_ack'
  ) {
    // Calm standing pose (never displays fault/blocked warning beacon for awaiting_review or pending_ack)
    return `
      <g transform="translate(190, 86) scale(1.14)">
        <g class="char-idle">
          <g class="walk-bob">
            <ellipse cx="0" cy="4" rx="11" ry="3.2" fill="rgba(15,23,42,0.18)"/>
            <!-- Legs -->
            <rect x="-5.5" y="-10" width="4.2" height="12" rx="2" fill="#334155"/>
            <rect x="1.2" y="-10" width="4.2" height="12" rx="2" fill="#1e293b"/>
            <!-- Torso -->
            <rect x="-8.5" y="-27" width="17" height="19" rx="5" fill="${a.outfit}"/>
            <path d="M-2 -27 L2 -27 L1 -17 L-1 -17 Z" fill="${a.tie}"/>
            <!-- Head -->
            <circle cx="0" cy="-35.5" r="8.2" fill="${a.skin}"/>
            ${renderHair(-35.5)}
            <circle cx="-2.4" cy="-35" r="1.1" fill="#0f172a"/>
            <circle cx="2.6" cy="-35" r="1.1" fill="#0f172a"/>
            <path d="M-2 -31.8 Q0 -30.2 2 -31.8" fill="none" stroke="#7c2d12" stroke-width="1" stroke-linecap="round"/>
            <!-- Relaxed arm holding coffee cup -->
            <rect x="7" y="-22" width="6.5" height="3.5" rx="1.6" fill="${a.skin}"/>
            <rect x="12.5" y="-25.5" width="5.5" height="6.5" rx="1.2" fill="#f8fafc" stroke="#94a3b8" stroke-width="0.7"/>
          </g>
        </g>
      </g>
    `;
  }

  if (status === 'blocked') {
    // Standing near desk with amber warning sign & beacon
    return `
      <g transform="translate(174, 86) scale(1.14)">
        <g class="char-blocked">
          <ellipse cx="0" cy="4" rx="11" ry="3.2" fill="rgba(15,23,42,0.2)"/>
          <rect x="-5.5" y="-10" width="4.2" height="12" rx="2" fill="#334155"/>
          <rect x="1.2" y="-10" width="4.2" height="12" rx="2" fill="#1e293b"/>
          <rect x="-8.5" y="-27" width="17" height="19" rx="5" fill="${a.outfit}"/>
          <path d="M-2 -27 L2 -27 L1 -17 L-1 -17 Z" fill="${a.tie}"/>
          <circle cx="0" cy="-35.5" r="8.2" fill="${a.skin}"/>
          ${renderHair(-35.5)}
          <circle cx="-2.4" cy="-35" r="1.1" fill="#0f172a"/>
          <circle cx="2.6" cy="-35" r="1.1" fill="#0f172a"/>
          <!-- Hand raised thoughtfully -->
          <rect x="7.5" y="-32" width="4" height="11" rx="2" fill="${a.skin}"/>
        </g>
      </g>
      <!-- Orange Blocked Warning Sign -->
      <g transform="translate(214, 42)">
        <g class="warn-beacon-glow">
          <polygon points="0,-13 13,10 -13,10" fill="#f59e0b" stroke="#78350f" stroke-width="1.4" stroke-linejoin="round"/>
          <rect x="-1.4" y="-6" width="2.8" height="8" rx="1" fill="#fffbeb"/>
          <circle cx="0" cy="5.5" r="1.6" fill="#fffbeb"/>
        </g>
      </g>
    `;
  }

  if (status === 'error') {
    // Red alert troubleshooting posture + flashing red beacon
    return `
      <g transform="translate(174, 86) scale(1.14)">
        <g class="char-error">
          <ellipse cx="0" cy="4" rx="11" ry="3.2" fill="rgba(15,23,42,0.22)"/>
          <rect x="-5.5" y="-10" width="4.2" height="12" rx="2" fill="#334155"/>
          <rect x="1.2" y="-10" width="4.2" height="12" rx="2" fill="#1e293b"/>
          <rect x="-8.5" y="-27" width="17" height="19" rx="5" fill="${a.outfit}"/>
          <path d="M-2 -27 L2 -27 L1 -17 L-1 -17 Z" fill="${a.tie}"/>
          <circle cx="0" cy="-35.5" r="8.2" fill="${a.skin}"/>
          ${renderHair(-35.5)}
          <circle cx="-2.4" cy="-35" r="1.1" fill="#0f172a"/>
          <circle cx="2.6" cy="-35" r="1.1" fill="#0f172a"/>
          <rect x="-13" y="-32" width="4" height="11" rx="2" fill="${a.skin}"/>
          <rect x="9" y="-32" width="4" height="11" rx="2" fill="${a.skin}"/>
        </g>
      </g>
      <!-- Red Error Beacon -->
      <g transform="translate(214, 40)">
        <g class="error-beacon-glow">
          <circle cx="0" cy="0" r="13" fill="#dc2626" opacity="0.24"/>
          <circle cx="0" cy="0" r="9" fill="#dc2626" stroke="#7f1d1d" stroke-width="1.4"/>
          <path d="M-3.5 -3.5 L3.5 3.5 M3.5 -3.5 L-3.5 3.5" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>
        </g>
      </g>
    `;
  }

  // no_data: desaturated calm outline
  return `
    <g transform="translate(178, 86) scale(1.12)">
      <g class="char-no_data">
        <ellipse cx="0" cy="4" rx="10" ry="3" fill="rgba(15,23,42,0.12)"/>
        <rect x="-7" y="-27" width="14" height="28" rx="5" fill="#94a3b8" stroke="#64748b" stroke-dasharray="3 2" stroke-width="1.2"/>
        <circle cx="0" cy="-35" r="7.5" fill="#cbd5e1" stroke="#64748b" stroke-dasharray="3 2" stroke-width="1.2"/>
        <text x="0" y="-32" text-anchor="middle" font-size="9" font-weight="700" fill="#475569">?</text>
      </g>
    </g>
  `;
}

function renderWorkstation(pal, status, isDark) {
  const screenColor =
    status === 'error'
      ? '#7f1d1d'
      : status === 'blocked'
        ? '#78350f'
        : status === 'no_data'
          ? '#334155'
          : isDark
            ? '#0c2734'
            : '#142d40';

  const screenGlow =
    status === 'working'
      ? `<rect class="screen-code-line" x="108" y="45" width="14" height="2" rx="1" fill="#34d399"/>
         <rect class="screen-code-line delay-1" x="108" y="49" width="19" height="2" rx="1" fill="#38bdf8"/>
         <rect class="screen-code-line delay-2" x="108" y="53" width="11" height="2" rx="1" fill="#fcd34d"/>`
      : status === 'error'
        ? `<text x="118" y="53" text-anchor="middle" font-size="11" font-weight="800" fill="#fca5a5">!</text>`
        : status === 'blocked'
          ? `<rect x="110" y="49" width="16" height="2.4" rx="1" fill="#fbbf24"/>`
          : status === 'no_data'
            ? `<text x="118" y="52" text-anchor="middle" font-size="6.5" font-weight="700" fill="#94a3b8">OFF</text>`
            : `<rect x="111" y="49" width="14" height="2" rx="1" fill="#60a5fa" opacity="0.6"/>`;

  return `
    <!-- 2.5D Workstation Desk & Monitor -->
    <g class="workstation">
      <!-- Monitor stand & screen -->
      <rect x="104" y="41" width="28" height="19" rx="2.5" fill="#1e293b"/>
      <rect x="106" y="43" width="24" height="15" rx="1.5" fill="${screenColor}"/>
      ${screenGlow}
      <rect x="116" y="60" width="4" height="4" fill="#475569"/>
      <rect x="111" y="63" width="14" height="2" rx="1" fill="#64748b"/>
      <!-- Desk surface (2.5D angled slab) -->
      <polygon points="74,64 140,64 146,70 68,70" fill="${pal.desk}"/>
      <rect x="68" y="70" width="78" height="5" fill="rgba(15,23,42,0.3)"/>
      <rect x="73" y="75" width="5" height="14" fill="${pal.desk}"/>
      <rect x="135" y="75" width="5" height="14" fill="${pal.desk}"/>
      <!-- Keyboard -->
      <rect x="97" y="65.5" width="16" height="2.5" rx="1" fill="#cbd5e1"/>
    </g>
  `;
}

function renderFloorSvg(floor, theme) {
  const isDark = theme === 'dark';
  const themeSet = isDark ? ROOM_PALETTES.dark : ROOM_PALETTES.light;
  const pal = themeSet[floor.roomTheme] || themeSet.command;

  const statusTintOverlay =
    floor.status === 'error'
      ? `<rect x="0" y="0" width="360" height="104" fill="#dc2626" opacity="${isDark ? '0.12' : '0.07'}"/>`
      : floor.status === 'blocked'
        ? `<rect x="0" y="0" width="360" height="104" fill="#d97706" opacity="${isDark ? '0.11' : '0.07'}"/>`
        : '';

  return `
    <svg viewBox="0 0 360 104" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <linearGradient id="sky-${floor.floor}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${themeSet.windowSky}"/>
          <stop offset="100%" stop-color="${themeSet.windowSkyBottom}"/>
        </linearGradient>
      </defs>

      <!-- Back Wall -->
      <rect x="0" y="0" width="360" height="72" fill="${pal.wall}"/>
      <!-- 2.5D Perspective Ceiling & Side Walls -->
      <polygon points="0,0 360,0 342,10 18,10" fill="${themeSet.ceiling}"/>
      <polygon points="0,0 18,10 18,72 0,88" fill="${pal.side}"/>
      <polygon points="360,0 342,10 342,72 360,88" fill="${pal.side}"/>

      <!-- 2.5D Perspective Floor -->
      <polygon points="18,72 342,72 360,104 0,104" fill="${pal.floor}"/>
      <line x1="18" y1="72" x2="342" y2="72" stroke="rgba(15,23,42,0.16)" stroke-width="1"/>
      <line x1="10" y1="84" x2="350" y2="84" stroke="${pal.plank}" stroke-width="1" opacity="0.6"/>
      <line x1="4" y1="95" x2="356" y2="95" stroke="${pal.plank}" stroke-width="1" opacity="0.6"/>

      <!-- Ceiling Lamp -->
      <rect x="152" y="8" width="32" height="3.5" rx="1.5" fill="${isDark ? '#fde68a' : '#94a3b8'}" opacity="${floor.status === 'no_data' ? '0.25' : '0.9'}"/>
      ${isDark && floor.status !== 'no_data' ? `<polygon points="154,11 182,11 205,72 132,72" fill="#fde68a" opacity="0.06"/>` : ''}

      <!-- Panoramic Window -->
      ${renderWindowBackdrop(themeSet, isDark, floor.floor)}

      <!-- Role-specific Room Furniture -->
      ${renderRoomProps(floor.roomTheme, pal.accent, isDark)}

      <!-- Workstation -->
      ${renderWorkstation(pal, floor.status, isDark)}

      <!-- Animated Character -->
      ${renderCharacter(floor.avatarTheme, floor.status)}

      <!-- Subtle Status Tint -->
      ${statusTintOverlay}
    </svg>
  `;
}

/**
 * Render the Rooftop Command Summary + 7F-1F 2.5D Architectural Tower View.
 */
export function renderTowerView({
  snapshot,
  summary,
  theme,
  selectedFloor,
  statusFilter,
  nowMs
}) {
  const { counts, completedToday, activeTasks, alertCount } = summary;
  const rooftop = deriveRooftopStatus({ summary, snapshot, nowMs });
  const hasAlert = rooftop.hasAlert;

  // Elevator Y-position mapped cleanly to selected floor (7F top -> 1F bottom)
  const floorIndex = Math.max(0, Math.min(6, 7 - (selectedFloor || 5)));
  const elevatorTopPct = Math.round(4 + floorIndex * 14);

  const visibleFloors =
    statusFilter === 'all'
      ? snapshot.floors
      : snapshot.floors.filter((f) => {
          if (statusFilter === 'waiting') {
            return f.status === 'awaiting_review' || f.status === 'pending_ack';
          }
          if (statusFilter === 'alert') {
            const stall = evaluateStallStatus(f, nowMs);
            return f.status === 'blocked' || f.status === 'error' || stall.isStalled;
          }
          return f.status === statusFilter;
        });

  const isMock = Boolean(snapshot.isMock);
  const waitingTotal =
    (counts.awaiting_review || 0) +
    (counts.pending_ack || 0) +
    (counts.acked || 0) +
    (counts.awaiting_approval || 0);
  const filters = [
    { key: 'all', label: `全部 (${snapshot.floors.length})` },
    { key: 'working', label: `執行中 (${counts.working})` },
    { key: 'idle', label: `待命 (${counts.idle})` },
    ...(waitingTotal > 0 ? [{ key: 'waiting', label: `待審／待收 (${waitingTotal})` }] : []),
    { key: 'alert', label: `警示 (${counts.blocked + counts.error + counts.stalled})` },
    { key: 'no_data', label: `未知 (${counts.no_data})` }
  ];

  const floorsHtml =
    visibleFloors.length === 0
      ? `<div class="card card-compact" style="text-align:center;color:var(--ink-muted);font-size:13px;">此篩選條件目前無對應樓層</div>`
      : visibleFloors
          .map((floor) => {
            const meta = STATUS_META[floor.status] || STATUS_META.no_data;
            const ack = ACK_META[floor.ackStatus] || ACK_META.NONE;
            const stall = evaluateStallStatus(floor, nowMs);
            const isSelected = selectedFloor === floor.floor;
            const progress = floor.currentTask?.progress;
            const hasProgress = typeof progress === 'number';
            const sha = floor.currentTask?.sha || floor.commitSha || null;
            const dotMon = floor.floor === 6 && floor.dotMonitor ? floor.dotMonitor : null;
            const isAwaitingReview =
              floor.status === 'awaiting_review' ||
              (floor.status === 'blocked' &&
                (floor.currentTask?.state === 'awaiting_review' || floor.reviewPending === true));
            const isPendingAck =
              floor.status === 'pending_ack' ||
              (floor.status === 'blocked' && floor.ackStatus === 'PENDING_ACK');
            const lastActivity = dotMon
              ? dotMon.observedAt || dotMon.githubWrittenAt || null
              : floor.githubLastActivityAt || floor.selfReportedWorkAt || floor.lastActivityAt || null;
            const floorAlertLabel = dotMon
              ? dotMon.state === 'valid'
                ? '單次查核'
                : dotMon.state === 'stale'
                  ? '查核已過期'
                  : dotMon.state === 'invalid'
                    ? '報告無效'
                    : '缺資料'
              : isPendingAck
                ? '等待接收'
                : isAwaitingReview
                  ? '待審查'
                  : meta.label;
            const taskLine = dotMon
              ? dotMon.state === 'valid' || dotMon.state === 'stale'
                ? `${dotMon.freshnessLabel} · 持續監控 NOT RUN`
                : floor.latestOutcome || '缺資料／報告無效'
              : floor.currentTask
                ? floor.currentTask.title
                : floor.status === 'idle'
                  ? floor.latestOutcome || '正常待命中（無指派任務）'
                  : '尚未串接外部來源（未知）';
            const rightTimeLabel = dotMon
              ? dotMon.observedAt
                ? `查核 ${formatRelativeTime(dotMon.observedAt, nowMs)}`
                : '缺資料'
              : lastActivity
                ? formatRelativeTime(lastActivity, nowMs)
                : '未知';

            return `
              <button
                type="button"
                class="floor-unit ${isSelected ? 'is-selected' : ''}"
                data-floor="${floor.floor}"
                data-status="${floor.status}"
                id="floor-btn-${floor.floor}f"
                aria-label="${floor.floor}F ${escapeHtml(floor.roomTitle)}，狀態${escapeHtml(floorAlertLabel)}，點擊檢視詳情"
              >
                <div class="floor-scene">
                  <span class="floor-plaque tabular">${floor.floor}F</span>
                  <span class="floor-alert-tag" data-status="${floor.status}">
                    ${escapeHtml(floorAlertLabel)}${stall.isStalled ? ' · 停滯' : ''}
                  </span>
                  ${renderFloorSvg(floor, theme)}
                </div>
                <div class="floor-slab">
                  <div class="floor-slab-top">
                    <div class="floor-title-wrap">
                      <span class="floor-room-name">${escapeHtml(floor.roomTitle)}</span>
                      ${sha ? `<span class="sha-chip">${escapeHtml(formatShortSha(sha))}</span>` : ''}
                    </div>
                    <span class="section-meta tabular">
                      ${escapeHtml(rightTimeLabel)}
                    </span>
                  </div>
                  <div class="floor-task-line">${escapeHtml(taskLine)}</div>
                  ${
                    hasProgress
                      ? `<div class="floor-progress-row">
                          <div class="progress-track">
                            <div class="progress-fill" data-tone="${meta.tone}" style="width:${progress}%"></div>
                          </div>
                          <span class="floor-progress-pct tabular">${progress}%</span>
                        </div>`
                      : ''
                  }
                  <div class="source-meta tabular" style="display:flex;justify-content:space-between;gap:6px;">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">來源：${escapeHtml(floor.dataSource?.label || '未串接')}</span>
                    <span style="flex-shrink:0;">${dotMon ? '非即時心跳' : floor.ackStatus && floor.ackStatus !== 'NONE' ? ack.label : ''}</span>
                  </div>
                </div>
              </button>
            `;
          })
          .join('');

  const auxSeats =
    Array.isArray(snapshot.auxiliarySeats) && snapshot.auxiliarySeats.length > 0
      ? snapshot.auxiliarySeats
      : [];

  const auxSeatsHtml =
    !isMock && auxSeats.length > 0
      ? `
        <div class="card card-compact" id="auxiliary-seats-card" style="margin-top:10px;">
          <div class="section-head" style="margin-bottom:6px;">
            <h3 class="section-title" style="font-size:13.5px;">備援與待接入席位（不影響 7F–1F 歷史）</h3>
            <span class="status-pill" data-tone="idle">4F Muse／Karina 同一成員</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px;">
            ${auxSeats
              .map(
                (seat) => `
              <div id="aux-seat-${escapeHtml(seat.id)}" style="padding:7px 9px;border-radius:8px;background:var(--surface-page);border:1px solid var(--border-subtle);">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                  <strong style="font-size:12.5px;color:var(--ink-primary);">${escapeHtml(seat.name)}</strong>
                  <span class="status-pill" data-tone="${seat.status === 'standby' ? 'idle' : 'muted'}">${escapeHtml(seat.statusLabel)}</span>
                </div>
                <div class="source-meta" style="margin-top:3px;">${escapeHtml(seat.dispatchPolicy)} · 額度：${escapeHtml(seat.quotaLabel)}</div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `
      : '';

  return `
    <section class="view-section" aria-label="AI Team Tower 總部大樓">
      <!-- Rooftop Command Terrace -->
      <div class="rooftop-deck" id="rooftop-summary">
        <div class="rooftop-spire">
          <div class="rooftop-label">
            <span class="rooftop-beacon ${hasAlert ? 'has-alert' : ''}"></span>
            <span>頂樓總覽 · ${isMock ? '模擬展示' : '真實資料'}</span>
          </div>
          <button
            type="button"
            class="rooftop-alert-pill ${hasAlert ? '' : 'is-clear'}"
            data-action="goto-monitor"
            id="rooftop-alert-btn"
          >
            ${rooftop.label}
          </button>
        </div>
        <div class="rooftop-stats tabular">
          <div class="roof-stat">
            <div class="roof-stat-val ok">${counts.working}/${counts.totalSeats}</div>
            <div class="roof-stat-key">執行中</div>
          </div>
          <div class="roof-stat">
            <div class="roof-stat-val">${completedToday}</div>
            <div class="roof-stat-key">已完成</div>
          </div>
          <div class="roof-stat">
            <div class="roof-stat-val">${activeTasks}</div>
            <div class="roof-stat-key">進行中</div>
          </div>
          <div class="roof-stat">
            <div class="roof-stat-val ${hasAlert ? 'warn' : ''}">${alertCount}</div>
            <div class="roof-stat-key">警示提醒</div>
          </div>
        </div>
      </div>

      <!-- Quick Status Filter -->
      <div class="chip-row" role="tablist" aria-label="樓層狀態篩選">
        ${filters
          .map(
            (f) => `
          <button
            type="button"
            class="filter-chip ${statusFilter === f.key ? 'is-active' : ''}"
            data-filter="${f.key}"
            id="filter-chip-${f.key}"
          >${f.label}</button>
        `
          )
          .join('')}
      </div>

      <!-- 2.5D Tower Cutaway Frame -->
      <div class="tower-frame" id="tower-building">
        <div class="elevator-shaft" aria-hidden="true">
          <div class="elevator-cable"></div>
          <div class="elevator-car" style="--elevator-top: ${elevatorTopPct}%">
            <div class="elevator-light"></div>
            <div class="elevator-window"></div>
          </div>
        </div>
        <div class="tower-floors">
          ${floorsHtml}
        </div>
      </div>

      ${auxSeatsHtml}

      <div class="tower-plinth">
        <span>點擊樓層查看 SHA、ACK 與額度</span>
        <span class="tabular">更新：${formatTimestampTpe(snapshot.connection?.fetchedAt || snapshot.generatedAt)}</span>
      </div>
    </section>
  `;
}
