import type { DateFolder, DriveNode } from '../api/types';
import { isSupportedMaterial } from './materialFormats';

const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

export function naturalCompare(a: string, b: string): number {
  const aNum = /^\d/.test(a);
  const bNum = /^\d/.test(b);
  if (aNum !== bNum) return aNum ? -1 : 1;
  return collator.compare(a, b);
}

export function sortByName<T>(items: T[], nameOf: (item: T) => string): T[] {
  return items.slice().sort((a, b) => naturalCompare(nameOf(a), nameOf(b)));
}

function sortFiles(nodes: DriveNode[], inAttachments: boolean): DriveNode[] {
  return nodes.slice().sort((a, b) => {
    const orderA = a.attachmentNumber ?? a.sortOrder ?? Number.MAX_SAFE_INTEGER;
    const orderB = b.attachmentNumber ?? b.sortOrder ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return inAttachments ? 0 : naturalCompare(a.name, b.name);
  });
}

function isDateFolder(node: DriveNode): node is DateFolder {
  return 'folderDate' in node && Boolean((node as DateFolder).folderDate);
}

function hasAnyFile(node: DriveNode): boolean {
  if (node.kind === 'file') return true;
  return (node.children ?? []).some(hasAnyFile);
}

function keepMaterialFolder(node: DriveNode): boolean {
  const name = node.name.trim();
  if (node.kind === 'folder' && (name === '본문' || name === '별첨' || name === '규정')) return hasAnyFile(node);
  return true;
}

function arrangeMeetingChildren(children: DriveNode[]): DriveNode[] {
  const rest: DriveNode[] = [];
  let body: DriveNode | undefined;
  let attachment: DriveNode | undefined;
  let regulation: DriveNode | undefined;

  for (const node of children) {
    const name = node.name.trim();
    if (node.kind === 'folder' && name === '본문') {
      if (hasAnyFile(node)) body = node;
      continue;
    }
    if (node.kind === 'folder' && name === '별첨') {
      if (hasAnyFile(node)) attachment = node;
      continue;
    }
    if (node.kind === 'folder' && name === '규정') {
      if (hasAnyFile(node)) regulation = node;
      continue;
    }
    rest.push(node);
  }

  return [
    ...(body ? [body] : []),
    ...(attachment ? [attachment] : []),
    ...(regulation ? [regulation] : []),
    ...sortByName(rest, (item) => item.name),
  ];
}

function supportedMaterialsOnly(node: DriveNode): DriveNode | null {
  if (node.kind === 'file') return isSupportedMaterial(node) ? node : null;
  const children = (node.children ?? []).map(supportedMaterialsOnly).filter((child): child is DriveNode => child !== null);
  if (!isDateFolder(node) && children.length === 0) return null;
  return { ...node, children };
}

function sortNode(node: DriveNode, inAttachments = false): DriveNode {
  const visible = supportedMaterialsOnly(node) ?? node;
  if (!visible.children) return visible;
  const attachmentOrder = inAttachments || visible.name.trim() === '별첨';
  const children = visible.children.map((child) => sortNode(child, attachmentOrder)).filter(keepMaterialFolder);
  if (isDateFolder(visible)) return { ...visible, children: arrangeMeetingChildren(children) };
  return { ...visible, children: sortFiles(children, attachmentOrder) };
}

export function sortDriveTree(folders: DateFolder[]): DateFolder[] {
  return folders
    .slice()
    .sort((a, b) => (a.dateKey < b.dateKey ? 1 : a.dateKey > b.dateKey ? -1 : 0))
    .map((folder) => sortNode(folder) as DateFolder);
}
