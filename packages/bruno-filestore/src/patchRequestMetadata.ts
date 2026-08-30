import * as YAML from 'yaml';
import { getBruRequestMetadataRanges } from '@usebruno/lang';
import type { CollectionFormat } from './types';

type RequestMetadata = {
  name: string;
  seq: number;
};

type Replacement = {
  start: number;
  end: number;
  value: string;
};

const applyReplacements = (content: string, replacements: Replacement[]): string => {
  return replacements
    .sort((a, b) => b.start - a.start)
    .reduce((result, replacement) => (
      result.slice(0, replacement.start) + replacement.value + result.slice(replacement.end)
    ), content);
};

const getLineEnding = (content: string): string => content.match(/\r\n|\r|\n/)?.[0] || '\n';

const patchYmlRequestMetadata = (content: string, metadata: RequestMetadata): string => {
  const document = YAML.parseDocument(content, { keepSourceTokens: true });
  if (document.errors.length > 0) {
    throw document.errors[0];
  }

  const nameNode = document.getIn(['info', 'name'], true) as YAML.Scalar | undefined;
  const seqNode = document.getIn(['info', 'seq'], true) as YAML.Scalar | undefined;
  const infoNode = document.get('info', true);
  if (!YAML.isMap(infoNode) || !infoNode.range || !YAML.isScalar(nameNode) || !nameNode.range) {
    throw new Error('Request raw content must contain a map with a scalar info.name value');
  }
  if (seqNode && (!YAML.isScalar(seqNode) || !seqNode.range)) {
    throw new Error('Request raw content must contain a scalar info.seq value');
  }
  if (infoNode.anchor || nameNode.anchor || seqNode?.anchor) {
    throw new Error('Anchored request metadata cannot be updated without changing aliased values');
  }
  const nameHasUnsafeTag = nameNode.tag && nameNode.tag !== 'tag:yaml.org,2002:str';
  const seqHasUnsafeTag = seqNode?.tag && seqNode.tag !== 'tag:yaml.org,2002:int';
  if (nameHasUnsafeTag || seqHasUnsafeTag) {
    throw new Error('Tagged request metadata cannot be updated safely');
  }

  const preserveTrailingLineBreak = (range: [number, number, number?], value: string): string => {
    const originalToken = content.slice(range[0], range[1]);
    const trailingLineBreak = originalToken.match(/(?:\r\n|\r|\n)$/)?.[0] || '';
    const firstLine = originalToken.split(/\r\n|\r|\n/, 1)[0];
    const blockHeaderComment = /^[>|]/.test(firstLine)
      ? firstLine.match(/[\t ]+#[^\r\n]*$/)?.[0] || ''
      : '';
    const previousCharacter = content[range[0] - 1] || '';
    const leadingSpace = range[0] === range[1] && !/\s/.test(previousCharacter) ? ' ' : '';
    const trailingSpace = range[0] === range[1] && content[range[1]] === '#' ? ' ' : '';
    return leadingSpace + value + trailingSpace + blockHeaderComment + trailingLineBreak;
  };

  const replacements: Replacement[] = [
    {
      start: nameNode.range[0],
      end: nameNode.range[1],
      value: preserveTrailingLineBreak(nameNode.range, JSON.stringify(metadata.name))
    }
  ];

  if (seqNode?.range) {
    replacements.push({
      start: seqNode.range[0],
      end: seqNode.range[1],
      value: preserveTrailingLineBreak(seqNode.range, String(metadata.seq))
    });
  } else {
    const sourceToken = infoNode.srcToken;
    const lineEnding = getLineEnding(content);
    if (sourceToken?.type === 'flow-collection') {
      const closeToken = sourceToken.end?.find((token) => token.type === 'flow-map-end');
      if (!closeToken) throw new Error('Request raw content must contain a complete info map');
      const lastItem = sourceToken.items?.[sourceToken.items.length - 1];
      const hasTrailingComma = !lastItem?.key && lastItem?.start?.some((token) => token.type === 'comma');
      const closeLineStart = Math.max(
        content.lastIndexOf('\n', closeToken.offset - 1),
        content.lastIndexOf('\r', closeToken.offset - 1)
      ) + 1;
      const closeLinePrefix = content.slice(closeLineStart, closeToken.offset);
      if (closeLineStart > sourceToken.offset && /^[\t ]*$/.test(closeLinePrefix)) {
        const lastPair = infoNode.items[infoNode.items.length - 1];
        const lastKey = lastPair?.key as YAML.Node | undefined;
        const keyOffset = lastKey?.range ? lastKey.range[0] : null;
        const keyLineStart = keyOffset === null
          ? closeLineStart
          : Math.max(content.lastIndexOf('\n', keyOffset - 1), content.lastIndexOf('\r', keyOffset - 1)) + 1;
        const itemIndentation = keyOffset === null
          ? `${closeLinePrefix}  `
          : content.slice(keyLineStart, keyOffset).match(/^[\t ]*/)?.[0] || '  ';
        const lastValue = lastPair?.value as YAML.Scalar | undefined;
        const separatorRange = lastValue?.range || lastKey?.range;
        if (separatorRange && !hasTrailingComma) {
          replacements.push({
            start: separatorRange[1],
            end: separatorRange[1],
            value: lastValue?.value === null ? ', ' : ','
          });
        }
        replacements.push({
          start: closeLineStart,
          end: closeLineStart,
          value: `${itemIndentation}seq: ${metadata.seq}${lineEnding}`
        });
      } else {
        replacements.push({
          start: closeToken.offset,
          end: closeToken.offset,
          value: `${sourceToken.items?.length && !hasTrailingComma ? ',' : ''} seq: ${metadata.seq} `
        });
      }
    } else {
      const insertionOffset = infoNode.range[1];
      const previousCharacter = content[insertionOffset - 1];
      const startsOnNewLine = previousCharacter === '\n' || previousCharacter === '\r';
      const sourceIndent = sourceToken && 'indent' in sourceToken ? sourceToken.indent : 2;
      const indentation = ' '.repeat(sourceIndent || 2);
      const hasFollowingContent = insertionOffset < content.length;
      replacements.push({
        start: insertionOffset,
        end: insertionOffset,
        value: `${startsOnNewLine ? '' : lineEnding}${indentation}seq: ${metadata.seq}${startsOnNewLine || hasFollowingContent ? lineEnding : ''}`
      });
    }
  }

  return applyReplacements(content, replacements);
};

const patchBruRequestMetadata = (content: string, metadata: RequestMetadata): string => {
  if (/\r|\n/.test(metadata.name) || metadata.name.startsWith(`'''`)) {
    throw new Error('Request name cannot be represented safely in BRU metadata');
  }

  const ranges = getBruRequestMetadataRanges(content);
  if (!ranges?.blocks?.length) {
    throw new Error('Request raw content must contain meta.name');
  }
  const allPairs = ranges.blocks.flatMap((block) => block.pairs);
  const sourceNamePair = [...allPairs].reverse().find((pair) => pair.key === 'name');
  if (!sourceNamePair) {
    throw new Error('Request raw content must contain meta.name');
  }

  const lastMetadataBlock = ranges.blocks[ranges.blocks.length - 1];
  const namePair = [...lastMetadataBlock.pairs].reverse().find((pair) => pair.key === 'name');
  const seqPair = [...lastMetadataBlock.pairs].reverse().find((pair) => pair.key === 'seq');
  const indentationPair = lastMetadataBlock.pairs[0] || sourceNamePair;
  const lineStart = Math.max(
    content.lastIndexOf('\n', indentationPair.keyStart - 1),
    content.lastIndexOf('\r', indentationPair.keyStart - 1)
  ) + 1;
  const indentation = content.slice(lineStart, indentationPair.keyStart).match(/^[\t ]*/)?.[0] || '  ';
  const lineEnding = getLineEnding(content);
  const insertedPairs: string[] = [];
  const replacements: Replacement[] = [];

  if (namePair) {
    replacements.push({ start: namePair.valueStart, end: namePair.valueEnd, value: metadata.name });
  } else {
    insertedPairs.push(`${indentation}name: ${metadata.name}${lineEnding}`);
  }

  if (seqPair) {
    replacements.push({ start: seqPair.valueStart, end: seqPair.valueEnd, value: String(metadata.seq) });
  } else {
    insertedPairs.push(`${indentation}seq: ${metadata.seq}${lineEnding}`);
  }

  if (insertedPairs.length > 0) {
    replacements.push({
      start: lastMetadataBlock.closeOffset,
      end: lastMetadataBlock.closeOffset,
      value: insertedPairs.join('')
    });
  }

  return applyReplacements(content, replacements);
};

export const patchRequestMetadata = (
  content: string,
  metadata: RequestMetadata,
  options: { format: CollectionFormat }
): string => {
  if (options.format === 'yml') {
    return patchYmlRequestMetadata(content, metadata);
  }
  if (options.format === 'bru') {
    return patchBruRequestMetadata(content, metadata);
  }
  throw new Error(`Unsupported format: ${options.format}`);
};
