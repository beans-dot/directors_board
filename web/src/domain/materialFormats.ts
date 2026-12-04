import type { DriveNode } from '../api/types';

type MaterialNode = Pick<DriveNode, 'name' | 'kind' | 'isPdf'>;

export function isSpreadsheet(node: MaterialNode): boolean {
  return node.kind === 'file' && !node.isPdf && /\.(xls|xlsx)$/i.test(node.name);
}

export function isSupportedMaterial(node: MaterialNode): boolean {
  return node.kind === 'file' && (node.isPdf || isSpreadsheet(node));
}
