// The terminals the picker offers. The API decides what exists: this list only gives the
// picker its names, so the page can be drawn before the first answer arrives.

export interface Terminal {
  code: string;
  name: string;
  city: string;
}

export const TERMINALS: readonly Terminal[] = [
  { code: 'LOS-JIB', name: 'Jibowu', city: 'Lagos' },
  { code: 'LOS-OSH', name: 'Oshodi', city: 'Lagos' },
  { code: 'ABJ-UTK', name: 'Utako', city: 'Abuja' },
  { code: 'IBA-CHL', name: 'Challenge', city: 'Ibadan' },
  { code: 'ENU-HOL', name: 'Holy Ghost', city: 'Enugu' },
  { code: 'PHC-WTL', name: 'Waterlines', city: 'Port Harcourt' },
  { code: 'KAN-SBG', name: 'Sabon Gari', city: 'Kano' },
];

export const DEFAULT_TERMINAL = 'LOS-JIB';

export function findTerminal(code: string): Terminal | undefined {
  return TERMINALS.find((terminal) => terminal.code === code);
}
