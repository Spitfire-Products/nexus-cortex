/**
 * Slash Command Autocomplete Popup
 *
 * Renders an autocomplete dropdown for slash commands in the fuzzycortex chalk CLI.
 * Shows command suggestions as user types "/" with fuzzy matching support.
 */

import { ThemeManager } from '@nexus-cortex/cli/dist/themes/ThemeManager.js';
import { stringCells } from './cellWidth.js';
import { rankSlashEntries, noSlashMatchLine, ellipsize, type SlashEntry } from '@nexus-cortex/core';
import { menuBoxWidth } from './frameLayout.js';
import { moveSelection, windowOffset, visibleRowsFor } from './menuWindow.js';
import {
  slashCommandRegistry,
  SlashCommandParser,
} from '@nexus-cortex/cli/dist/commands/slash/index.js';

/**
 * Category icons for visual distinction
 */
const CATEGORY_ICONS: Record<string, string> = {
  models: '',
  session: '',
  cache: '',
  mcp: '',
  tools: '',
  config: '•',
  system: '•',
};

/**
 * Autocomplete state
 */
export interface AutocompleteState {
  /** Whether popup is visible */
  visible: boolean;
  /** Current suggestions */
  suggestions: AutocompleteSuggestion[];
  /** Selected index */
  selectedIndex: number;
  /** Scroll offset for windowed display */
  scrollOffset: number;
  /** Current input being completed */
  input: string;
  /** Number of lines rendered (for clearing) */
  renderedLines: number;
  /** What was typed when nothing matches (the popup then shows one line saying so); null otherwise */
  noMatch: string | null;
}

/**
 * Extended suggestion with category info
 */
export interface AutocompleteSuggestion {
  label: string;
  value: string;
  description?: string;
  category?: string;
  type: 'command' | 'subcommand' | 'argument';
  /** The whole line to put in the composer when this is picked from the ranked root list (`/session list`) */
  fullPath?: string;
}

/**
 * Create initial autocomplete state
 */
export function createAutocompleteState(): AutocompleteState {
  return {
    visible: false,
    suggestions: [],
    selectedIndex: 0,
    scrollOffset: 0,
    input: '',
    renderedLines: 0,
    noMatch: null,
  };
}

/**
 * Slash Command Autocomplete Manager
 *
 * Handles the autocomplete popup rendering and state management
 * for fuzzycortex's raw terminal input.
 */
export class SlashCommandAutocomplete {
  private state: AutocompleteState;
  private maxVisible: number;
  private preferredVisible: number;
  /** Pane too short for the bordered box: plain rows only. */
  private compact = false;

  constructor(maxVisible = 8) {
    this.state = createAutocompleteState();
    this.maxVisible = maxVisible;
    this.preferredVisible = maxVisible;
  }

  /** Popup chrome rows: top border, header, separator, separator, hints, bottom border, plus the two "more" rows. */
  static readonly CHROME_ROWS = 8;

  /**
   * Tell the popup how tall the pane is and how many rows the input frame itself uses, so the list shrinks to fit instead of
   * pushing the frame past the pane (which scrolls the popup off the top).
   */
  setLayout(paneRows: number | undefined, frameRows: number): void {
    const rows = paneRows && paneRows > 0 ? paneRows : 24;
    this.compact = rows - frameRows - 1 < SlashCommandAutocomplete.CHROME_ROWS + 3;
    this.maxVisible = visibleRowsFor(rows, frameRows, this.compact ? 0 : SlashCommandAutocomplete.CHROME_ROWS, this.preferredVisible);
    this.state.scrollOffset = windowOffset(this.state.selectedIndex, this.state.scrollOffset, this.state.suggestions.length, this.maxVisible);
  }

  /**
   * Get current state
   */
  getState(): AutocompleteState {
    return { ...this.state };
  }

  /**
   * Check if popup is visible
   */
  isVisible(): boolean {
    return this.state.visible || this.state.noMatch !== null;
  }

  /**
   * Update suggestions based on input
   */
  async update(input: string): Promise<void> {
    this.state.input = input;
    this.state.noMatch = null;

    // Only show popup when input starts with /
    if (!input.startsWith('/')) {
      this.hide();
      return;
    }

    // Get partial token being typed
    const { path, partial } = SlashCommandParser.getPartialToken(input);

    let suggestions: AutocompleteSuggestion[] = [];

    if (path.length === 0) {
      // Completing root command - every command when nothing is typed after the slash; otherwise the shared ranking (core
      // rankSlashEntries: the same order as neoncortex) over commands and sub-commands
      const allCommands = slashCommandRegistry.getAllCommands();
      if (!partial) {
        suggestions = allCommands.map(cmd => ({
          label: cmd.name,
          value: cmd.name,
          description: cmd.description,
          category: cmd.category,
          type: 'command' as const,
        }));
      } else {
        const entries: Array<SlashEntry & { category: string }> = [];
        for (const cmd of allCommands) {
          entries.push({ fullPath: `/${cmd.name}`, name: cmd.name, altName: cmd.altName, description: cmd.description, category: cmd.category });
          for (const sub of cmd.subcommands ?? []) {
            entries.push({ fullPath: `/${cmd.name} ${sub.name}`, name: cmd.name, sub: sub.name, description: sub.description, category: cmd.category });
          }
        }
        suggestions = rankSlashEntries(partial, entries).map(e => ({
          label: e.sub ? `${e.name} ${e.sub}` : e.name,
          value: e.sub ? e.sub : e.name,
          description: e.description,
          category: e.category,
          type: e.sub ? 'subcommand' as const : 'command' as const,
          fullPath: e.fullPath,
        }));
        if (suggestions.length === 0) this.state.noMatch = noSlashMatchLine(`/${partial}`);
      }
    } else if (path.length === 1) {
      // Completing subcommand
      const command = slashCommandRegistry.getCommand(path[0]!);
      if (command?.subcommands) {
        const filtered = partial
          ? command.subcommands.filter(sub =>
              sub.name.toLowerCase().startsWith(partial.toLowerCase()) ||
              sub.altName?.toLowerCase().startsWith(partial.toLowerCase())
            )
          : command.subcommands;

        suggestions = filtered.map(sub => ({
          label: sub.name,
          value: sub.name,
          description: sub.description,
          category: command.category,
          type: 'subcommand' as const,
        }));
      }
    }

    // Update state
    if (suggestions.length > 0) this.state.noMatch = null;
    this.state.suggestions = suggestions;
    this.state.selectedIndex = 0;
    this.state.scrollOffset = 0;
    this.state.visible = suggestions.length > 0;
  }

  /**
   * Move selection up
   */
  moveUp(): void {
    this.move(-1);
  }

  /**
   * Move selection down
   */
  moveDown(): void {
    this.move(1);
  }

  private move(delta: number): void {
    if (!this.state.visible || this.state.suggestions.length === 0) return;
    this.state.selectedIndex = moveSelection(this.state.selectedIndex, delta, this.state.suggestions.length);
    this.state.scrollOffset = windowOffset(this.state.selectedIndex, this.state.scrollOffset, this.state.suggestions.length, this.maxVisible);
  }

  /**
   * Get the selected suggestion
   */
  getSelected(): AutocompleteSuggestion | null {
    if (!this.state.visible || this.state.suggestions.length === 0) {
      return null;
    }
    return this.state.suggestions[this.state.selectedIndex] ?? null;
  }

  /**
   * Accept current selection and return new input
   */
  accept(): string | null {
    const selected = this.getSelected();
    if (!selected) return null;

    const { path } = SlashCommandParser.getPartialToken(this.state.input);

    // Build new input with selected value
    let newInput = '/';
    if (selected.fullPath) {
      newInput = selected.fullPath;
    } else if (path.length === 0) {
      // Selected a root command
      newInput += selected.value;
    } else {
      // Selected a subcommand
      newInput += path.join(' ') + ' ' + selected.value;
    }

    this.hide();
    return newInput;
  }

  /**
   * Hide the popup
   */
  hide(): void {
    this.state.visible = false;
    this.state.noMatch = null;
    this.state.suggestions = [];
    this.state.selectedIndex = 0;
    this.state.scrollOffset = 0;
  }

  /**
   * Render the autocomplete popup
   * Returns array of lines to display
   */
  render(): string[] {
    if (this.state.noMatch !== null && this.state.suggestions.length === 0) {
      // nothing matches: one dim line says so (the menu used to vanish with no word)
      const termWidth = process.stdout.columns || 80;
      this.state.renderedLines = 1;
      return [ThemeManager.getExtendedTheme().dimmed(' ' + ellipsize(this.state.noMatch, Math.max(8, termWidth - 3), stringCells))];
    }
    if (!this.state.visible || this.state.suggestions.length === 0) {
      this.state.renderedLines = 0;
      return [];
    }

    const theme = ThemeManager.getExtendedTheme();
    if (this.compact) return this.renderCompact(theme);
    const lines: string[] = [];
    const termWidth = process.stdout.columns || 80;
    const boxWidth = menuBoxWidth(termWidth);   // follows the window up to MENU_BOX_MAX_WIDTH (was capped at 60)

    // Calculate visible window
    const visibleSuggestions = this.state.suggestions.slice(
      this.state.scrollOffset,
      this.state.scrollOffset + this.maxVisible
    );

    const showUpArrow = this.state.scrollOffset > 0;
    const showDownArrow =
      this.state.scrollOffset + this.maxVisible < this.state.suggestions.length;

    // Box top border
    lines.push(theme.colors.info('╭' + '─'.repeat(boxWidth - 2) + '╮'));

    // Header
    const headerText = ` Commands (${this.state.suggestions.length}) `.slice(0, Math.max(0, boxWidth - 2));
    const headerPadding = Math.max(0, boxWidth - 2 - headerText.length);
    lines.push(
      theme.colors.info('│') +
      theme.dimmed(headerText) +
      ' '.repeat(headerPadding) +
      theme.colors.info('│')
    );

    // Separator
    lines.push(theme.colors.info('├' + '─'.repeat(boxWidth - 2) + '┤'));

    // Up arrow indicator (row reserved whenever the list scrolls, so the popup keeps one height while moving through it)
    const scrolls = true; // both rows are always reserved: the popup keeps ONE height while it is open, however far the filter narrows the list
    if (scrolls) {
      lines.push(
        theme.colors.info('│') +
        theme.dimmed(showUpArrow ? ' ▲ more' : '       ') +
        ' '.repeat(Math.max(0, boxWidth - 2 - 7)) +
        theme.colors.info('│')
      );
    }

    // Suggestions
    for (let i = 0; i < visibleSuggestions.length; i++) {
      const suggestion = visibleSuggestions[i]!;
      const actualIndex = this.state.scrollOffset + i;
      const isSelected = actualIndex === this.state.selectedIndex;

      const icon = CATEGORY_ICONS[suggestion.category || ''] || '•';
      const indicator = isSelected ? theme.colors.info('❯') : ' ';

      // Format: ❯ • models      - List and manage AI models   (padded by measured cells so the right border lines up)
      const inner = boxWidth - 2;
      const labelWidth = 18;
      const label = ellipsize(suggestion.label, labelWidth, stringCells).padEnd(labelWidth);
      const fixed = 1 + 1 + 1 + stringCells(icon) + 1 + labelWidth + 3; // " ❯ • label - "
      const descMax = Math.max(0, inner - fixed);
      const desc = ellipsize(suggestion.description || '', descMax, stringCells);   // cut with an ellipsis, never mid-word silence

      let line = ` ${indicator} ${icon} `;
      line += isSelected ? theme.colors.info(label) : theme.colors.success(label);
      line += theme.dimmed(' - ' + desc);
      const used = fixed + stringCells(desc);
      line += ' '.repeat(Math.max(0, inner - used));

      lines.push(theme.colors.info('│') + line + theme.colors.info('│'));
    }

    // Blank rows so a short (filtered) list does not shrink the box
    for (let i = visibleSuggestions.length; i < this.maxVisible; i++) {
      lines.push(theme.colors.info('│') + ' '.repeat(Math.max(0, boxWidth - 2)) + theme.colors.info('│'));
    }

    // Down arrow indicator
    if (scrolls) {
      lines.push(
        theme.colors.info('│') +
        theme.dimmed(showDownArrow ? ' ▼ more' : '       ') +
        ' '.repeat(Math.max(0, boxWidth - 2 - 7)) +
        theme.colors.info('│')
      );
    }

    // Footer with hints
    lines.push(theme.colors.info('├' + '─'.repeat(boxWidth - 2) + '┤'));
    let hints = ' ↑↓ select • Tab complete • Enter run • Esc close ';
    if (hints.length > boxWidth - 2) hints = hints.slice(0, Math.max(0, boxWidth - 3)) + '…';
    const hintsPadding = Math.max(0, boxWidth - 2 - hints.length);
    lines.push(
      theme.colors.info('│') +
      theme.dimmed(hints) +
      ' '.repeat(hintsPadding) +
      theme.colors.info('│')
    );

    // Box bottom border
    lines.push(theme.colors.info('╰' + '─'.repeat(boxWidth - 2) + '╯'));

    this.state.renderedLines = lines.length;
    return lines;
  }

  /** Short pane: just the rows (marker, name, description), one height, no box. */
  private renderCompact(theme: any): string[] {
    const termWidth = process.stdout.columns || 80;
    const lines: string[] = [];
    const visible = this.state.suggestions.slice(this.state.scrollOffset, this.state.scrollOffset + this.maxVisible);
    for (let i = 0; i < this.maxVisible; i++) {
      const sug = visible[i];
      if (!sug) { lines.push(''); continue; }
      const selected = this.state.scrollOffset + i === this.state.selectedIndex;
      const label = ellipsize(sug.label, 18, stringCells).padEnd(18);
      const room = Math.max(0, termWidth - 1 - 4 - 18 - 3);
      const desc = ellipsize(sug.description || '', room, stringCells);
      lines.push(` ${selected ? theme.colors.info('❯') : ' '} ${selected ? theme.colors.info(label) : theme.colors.success(label)}${theme.dimmed(' - ' + desc)}`);
    }
    this.state.renderedLines = lines.length;
    return lines;
  }

  /**
   * Get number of lines last rendered (for clearing)
   */
  getRenderedLineCount(): number {
    return this.state.renderedLines;
  }
}

/**
 * Global autocomplete instance
 */
export const slashCommandAutocomplete = new SlashCommandAutocomplete();
