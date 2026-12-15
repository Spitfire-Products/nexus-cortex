/**
 * CommandSuggestions - Autocomplete dropdown for slash commands
 *
 * Displays fuzzy-matched command suggestions as user types.
 */

import React, { useRef } from 'react';
import { Box, Text } from 'ink';
import { Colors } from '@nexus-cortex/cli/dist/themes/colors.js';
import { windowOffset, visibleRowsFor } from '../../ui/menuWindow.js';
import type { FlatCommand } from '../commands/slashCommands.js';

export interface CommandSuggestionsProps {
  suggestions: FlatCommand[];
  selectedIndex: number;
  maxVisible?: number;
}

/**
 * Category icons
 */
const categoryIcons: Record<string, string> = {
  core: '⚡',
  model: '',
  session: '',
  config: '⚙',
  tools: '',
  mcp: '',
};

/**
 * CommandSuggestions - Dropdown showing matching slash commands
 * Shows items with scroll indicators for navigating the full list
 */
export const CommandSuggestions: React.FC<CommandSuggestionsProps> = ({
  suggestions,
  selectedIndex,
  maxVisible = 8,
}) => {
  const offsetRef = useRef(0); // before the early return: hooks must run on every render
  if (suggestions.length === 0) {
    return null;
  }

  // The list moves only when the selection leaves the window (no re-centring under the cursor), and the box keeps ONE height
  // while it is open: blank rows pad a short list, and the two "more" rows are always reserved when the list scrolls.
  const rows = process.stdout.rows;
  const paneRows = rows && rows > 0 ? rows : 24;
  const compact = paneRows - 7 - 1 < 7 + 3; // too short for the bordered box: plain rows only
  const fit = visibleRowsFor(paneRows, 7, compact ? 0 : 7, maxVisible);
  const scrollOffset = windowOffset(selectedIndex, offsetRef.current, suggestions.length, fit);
  offsetRef.current = scrollOffset;

  const visibleSuggestions = suggestions.slice(scrollOffset, scrollOffset + fit);
  const padRows = Math.max(0, fit - visibleSuggestions.length);

  const scrolls = !compact && suggestions.length > fit;
  const showUpArrow = scrollOffset > 0;
  const showDownArrow = scrollOffset + fit < suggestions.length;

  return (
    <Box
      flexDirection="column"
      borderStyle={compact ? undefined : 'single'}
      borderColor={Colors.AccentCyan}
      paddingX={compact ? 0 : 1}
      marginBottom={compact ? 0 : 1}
    >
      {/* Header */}
      {!compact && <Box marginBottom={0}>
        <Text dimColor>
          Commands ({suggestions.length})
        </Text>
      </Box>}

      {/* Scroll indicator up */}
      {scrolls && (
        <Box>
          <Text dimColor>{showUpArrow ? '  ▲ more' : ' '}</Text>
        </Box>
      )}

      {/* Suggestions list */}
      {visibleSuggestions.map((suggestion, index) => {
        const actualIndex = scrollOffset + index;
        const isSelected = actualIndex === selectedIndex;
        const icon = categoryIcons[suggestion.category] || '•';

        return (
          <Box key={suggestion.fullPath} flexDirection="row">
            {/* Selection indicator */}
            <Text color={isSelected ? Colors.AccentCyan : undefined}>
              {isSelected ? '❯' : ' '}
            </Text>

            {/* Category icon */}
            <Box flexShrink={0}><Text> {icon} </Text></Box>

            {/* Command path */}
            <Box width={20} flexShrink={0}>
              <Text
                color={isSelected ? Colors.AccentCyan : Colors.AccentGreen}
                bold={isSelected}
              >
                {suggestion.fullPath}
              </Text>
            </Box>

            {/* Description */}
            <Box flexGrow={1}>
              <Text
                color={isSelected ? Colors.Foreground : Colors.Gray}
                wrap="truncate"
              >
                {suggestion.description}
              </Text>
            </Box>
          </Box>
        );
      })}

      {Array.from({ length: padRows }, (_, i) => (
        <Box key={`pad-${i}`}>
          <Text> </Text>
        </Box>
      ))}

      {/* Scroll indicator down */}
      {scrolls && (
        <Box>
          <Text dimColor>{showDownArrow ? '  ▼ more' : ' '}</Text>
        </Box>
      )}

      {/* Footer hints */}
      {!compact && (
        <Box marginTop={0} borderStyle={undefined}>
          <Text dimColor>
            ↑↓ select • Tab complete • Enter execute • Esc close
          </Text>
        </Box>
      )}
    </Box>
  );
};

export default CommandSuggestions;
