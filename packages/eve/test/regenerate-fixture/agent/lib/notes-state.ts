import { defineState } from 'eve/context';

export const notesState = defineState('regenerate.notes', () => ({
  writes: 0,
  last: '',
}));
