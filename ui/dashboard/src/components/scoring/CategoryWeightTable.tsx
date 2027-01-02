'use client';

import { useState } from 'react';
import { ActionIcon, Input, Table, Text, TextInput, Tooltip } from '@mantine/core';
import { IconX } from '@tabler/icons-react';
import { weightOf, type CategoryWeights, type InsightScoringView, type ScoringCategory } from '@/lib/insight-scoring-api';

/**
 * The weight a field's text states: a plain decimal ("2", "0.05"), or NaN for
 * anything else -- empty, partial, or another notation -- which the page treats
 * as invalid rather than guessing at.
 */
export function parseWeight(text: string): number {
  const t = text.trim();
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

/** True when w is a weight the engine applies: inside (0, max]. */
export function validWeight(w: number, max: number | undefined): boolean {
  return Number.isFinite(w) && w > 0 && (max === undefined || w <= max);
}

function categoryName(id: string, label?: string): string {
  return label || id.replace(/[_-]+/g, ' ');
}

function shown(w: number | undefined): string {
  return w === undefined ? '—' : `×${w}`;
}

/**
 * One row per risk category: what the pack declares, what this project says,
 * and what the next run will use. "Next run uses" is the server's resolution
 * of what is SAVED — the preview below the table is what shows the effect of
 * an edit.
 */
// Whether the project's pack declares this category.
//
// `in_pack` is the answer where the API sends it. Where it does not -- a
// dashboard rolled out ahead of the API -- a present `pack_weight` still
// proves membership, which is what this table read before the flag existed.
// Without that fallback every weighted pack category is labelled "Not in this
// project's pack" beside its own pack weight for the length of the rollout.
//
// The flag is what adds the case a weight cannot express: a category the pack
// declares and gives no usable weight.
function inPackOf(cat: ScoringCategory): boolean {
  if (cat.global) return true;
  if (cat.in_pack !== undefined) return cat.in_pack;
  // Old API. Two one-way signals, because neither alone covers the rollout:
  // a pack row declared with no usable weight has no `pack_weight`, and a
  // LABEL is set only on a taxonomy row -- `categories()` builds globals and
  // project-only ids without one -- so a label present means the pack
  // declared it. A label absent proves nothing, hence the weight below.
  if (cat.label) return true;
  return cat.pack_weight !== undefined;
}

export default function CategoryWeightTable({
  view,
  draft,
  editable,
  maxWeight,
  onChange,
}: {
  view: InsightScoringView;
  draft: CategoryWeights;
  editable: boolean;
  maxWeight: number | undefined;
  onChange: (id: string, weight: number | undefined) => void;
}) {
  // What the admin typed, per row. A plain text field rather than a number
  // input: a number input's formatter rewrites what it is given -- it strips a
  // pasted "0.1e1" to 0.11, clamps to its min on an arrow key, and empties
  // unfinished text on blur -- and every one of those rewrites happens before
  // a change handler can tell it apart from what was meant. Here the text is
  // exactly what was typed, and parseWeight is the only reading of it.
  const [texts, setTexts] = useState<Record<string, string>>({});
  const errorText = maxWeight ? `Above 0, at most ${maxWeight}` : 'Must be above 0';
  const storedHere = view.project.category_weights;

  const editCell = (id: string, name: string, packWeight: number | undefined, inPack: boolean) => {
    const value = weightOf(draft, id);
    const invalid = value !== undefined && !validWeight(value, maxWeight);
    // The typed text is shown only while it still says what the draft holds,
    // so a Discard or a save -- which re-seed the draft -- replace it with the
    // stored number.
    const raw = Object.prototype.hasOwnProperty.call(texts, id) ? texts[id] : undefined;
    const parsedRaw = raw === undefined ? undefined : parseWeight(raw);
    const rawStands = raw !== undefined && parsedRaw !== undefined && value !== undefined &&
      (Number.isNaN(parsedRaw) ? Number.isNaN(value) : parsedRaw === value);
    const shownValue = rawStands ? raw : (value === undefined || Number.isNaN(value) ? '' : String(value));
    const errorId = `weight-error-${id}`;
    // One source for the outcome sentence: it is both the tooltip and the
    // button's accessible description, and two copies would drift.
    const outcomeId = `weight-clear-outcome-${id}`;
    // Whether the ROW survives is pack membership, not whether the pack gave
    // it a usable weight: a taxonomy entry with an omitted or out-of-range
    // weight is declared by the pack and arrives unweighted, and clearing a
    // project weight leaves it in the table. Reading that from `pack_weight`
    // told such a row it would disappear.
    const clearOutcome = packWeight !== undefined
      ? `go back to the pack's weight of ×${packWeight}`
      : inPack
        ? "this project's pack has no weight for this category, so it becomes Not weighted"
        : 'this category is not in the pack, so saving removes the row';
    return (
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <TextInput
          size="xs"
          w={96}
          inputMode="decimal"
          aria-label={`This project's weight for ${name}`}
          data-testid={`weight-input-${id}`}
          placeholder="Inherit"
          value={shownValue}
          disabled={!editable}
          // The outline here; the message is the always-present line below.
          error={invalid}
          aria-errormessage={invalid ? errorId : undefined}
          onChange={(e) => {
            const text = e.currentTarget.value;
            setTexts((prev) => ({ ...prev, [id]: text }));
            // Emptying the field never removes a stored weight -- that is the
            // clear button's job alone. On a row the project stores nothing
            // for, an empty field is just the row as it was: inheriting.
            if (text.trim() === '' && weightOf(storedHere, id) === undefined) {
              onChange(id, undefined);
              return;
            }
            onChange(id, parseWeight(text));
          }}
        />
        {/* The tooltip names the DESTINATION, not a layer. "Inherit from the
            layer below" was written when there were three layers (the pack, a
            deployment default, the project). There are two now, so "below"
            named something the reader could neither see nor count.
            Three outcomes, because the row has three shapes. With a pack
            weight it falls back to that number, a column two cells to the
            left. With none but a global id it stays and reads "Not weighted".
            With neither, the row exists ONLY because the project stores a
            weight for it -- `categories()` keeps such an id precisely to keep
            a stored weight visible -- so clearing and saving removes the row
            altogether, and saying "Not weighted" would describe a row that is
            no longer there. */}
        {editable && value !== undefined ? (
          <Tooltip
            // multiline, because the no-pack sentence is long enough that
            // Mantine's default single line runs past a narrow window and the
            // reader loses the half that says what clearing actually does.
            multiline
            w={260}
            // Visual only. The tooltip opens on focus as well as hover so a
            // keyboard user SEES the outcome, but the accessible description
            // below is what announces it -- and that one exists before the
            // button is focused, which Mantine's own `aria-describedby` does
            // not: it is added when the tooltip opens, and a reader
            // announcing the button on focus can miss it.
            //
            // One description, present at all times, and the name stays the
            // action alone -- the sentence was briefly in the aria-label too
            // and got announced twice.
            events={{ hover: true, focus: true, touch: true }}
            label={`Clear — ${clearOutcome}`}
          >
            <ActionIcon
              variant="subtle"
              size="sm"
              aria-label={`Clear the weight for ${name}`}
              aria-describedby={outcomeId}
              data-testid={`weight-clear-${id}`}
              onClick={() => onChange(id, undefined)}
            >
              <IconX size={14} />
            </ActionIcon>
          </Tooltip>
        ) : (
          // The button's space is kept when it is not offered, so a row
          // does not change width as a weight is typed or cleared.
          <ActionIcon variant="subtle" size="sm" aria-hidden tabIndex={-1} style={{ visibility: 'hidden' }}>
            <IconX size={14} />
          </ActionIcon>
        )}
        {/* The description the button points at, present whether or not the
            tooltip is open.
            `aria-hidden` so it is not ALSO met as standalone text by a reader
            browsing the table, having just heard it as the button's
            description. A node referenced directly by aria-describedby is
            still used to compute that description when hidden -- the accname
            rule -- which is also why this is not `display: none`, which not
            every implementation resolves. */}
        {editable && value !== undefined && (
          <span
            id={outcomeId}
            aria-hidden
            data-testid={`weight-clear-outcome-${id}`}
            style={{
              position: 'absolute', width: 1, height: 1, margin: -1,
              padding: 0, overflow: 'hidden', clip: 'rect(0 0 0 0)',
              whiteSpace: 'nowrap', border: 0,
            }}
          >
            {`Clearing: ${clearOutcome}`}
          </span>
        )}
        </div>
        {/* The error line, rendered on every row and shown only while the
            value is invalid. Its space is always taken, so a row keeps its
            height as a value turns valid or invalid and the table never
            jumps. Mantine's own error element, so it measures exactly what
            the input's built-in error line would. */}
        <Input.Error
          id={errorId}
          size="xs"
          style={{ visibility: invalid ? 'visible' : 'hidden', whiteSpace: 'nowrap' }}
          data-testid={`weight-error-${id}`}
        >
          {errorText}
        </Input.Error>
      </div>
    );
  };

  return (
    <Table striped withTableBorder data-testid="category-weight-table">
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Category</Table.Th>
          <Table.Th>Pack</Table.Th>
          <Table.Th>This project</Table.Th>
          <Table.Th>Next run uses</Table.Th>
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {view.categories.map((cat) => {
          const name = categoryName(cat.id, cat.label);
          const effective = weightOf(view.effective_weights, cat.id);
          return (
            <Table.Tr key={cat.id} data-testid={`weight-row-${cat.id}`}>
              <Table.Td>
                <Text size="sm" fw={500}>{name}</Text>
                {/* Pack MEMBERSHIP, not whether the pack weighted it: a
                    declared category with an omitted or out-of-range weight is
                    in the pack and simply unweighted. */}
                {!inPackOf(cat) && (
                  <Text size="xs" c="dimmed">Not in this project&apos;s pack</Text>
                )}
              </Table.Td>
              <Table.Td>{shown(cat.pack_weight)}</Table.Td>
              <Table.Td>{editCell(cat.id, name, cat.pack_weight, inPackOf(cat))}</Table.Td>
              <Table.Td data-testid={`weight-effective-${cat.id}`}>
                {effective === undefined ? 'Not weighted' : `×${effective}`}
              </Table.Td>
            </Table.Tr>
          );
        })}
      </Table.Tbody>
    </Table>
  );
}
