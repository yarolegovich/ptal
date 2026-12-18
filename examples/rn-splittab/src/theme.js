export const LIGHT_THEME = {
  mode: 'light',
  bg: '#F7F6F2',
  surface: '#FFFFFF',
  surfaceAlt: '#EFECE5',
  border: '#E4E0D5',
  ink: '#14161A',
  muted: '#5E6472',
  accent: '#0F766E',
  accentInk: '#FFFFFF',
  accentSoft: '#CCFBF1',
  positive: '#15803D',
  danger: '#DC2626',
  dangerSoft: '#FEE2E2',
};

export const DARK_THEME = {
  mode: 'dark',
  bg: '#121316',
  surface: '#1B1D22',
  surfaceAlt: '#24272E',
  border: '#2E323B',
  ink: '#F2F3F5',
  muted: '#9CA3AF',
  accent: '#2DD4BF',
  accentInk: '#0B1F1D',
  accentSoft: '#134E4A',
  positive: '#4ADE80',
  danger: '#F87171',
  dangerSoft: '#450A0A',
};

export function formatMoney(value) {
  return `$${Number(value).toFixed(2)}`;
}
