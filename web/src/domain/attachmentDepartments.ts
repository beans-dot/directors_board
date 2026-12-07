import type { AdminSettings, AttachmentDepartment, DriveNode } from '../api/types';

const defaultDepartments: AttachmentDepartment[] = [
  { id: '기획', name: '기획처' },
  { id: '교무', name: '교무처' },
  { id: '입학', name: '입학홍보처' },
  { id: '산학', name: '산학협력처' },
  { id: '학생', name: '학생취업처' },
  { id: '행정', name: '행정지원처' },
];

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('ko', { granularity: 'grapheme' }) : null;

export function shortDepartmentName(name: string): string {
  const letters = graphemes ? Array.from(graphemes.segment(name), (letter) => letter.segment) : Array.from(name.normalize('NFC'));
  return letters.slice(0, 2).join('');
}

export function attachmentFolderName(node: DriveNode): string | undefined {
  if (node.kind !== 'folder') return;
  if (node.departmentId) return node.name;
  if (node.path.split('/').at(-2) !== '별첨') return;
  return defaultDepartments.find((department) => department.id === node.name)?.name ?? node.name;
}

export function attachmentDepartment(file: { name: string; department?: string }): string {
  if (file.department) return file.department;
  return /[[［]\s*(기획|교무|입학|학생|산학|행정)/.exec(file.name)?.[1] ?? '기타';
}

export function meetingAttachmentDepartments(settings: AdminSettings): AttachmentDepartment[] {
  if (settings.attachmentDepartments) return settings.attachmentDepartments;
  // Older servers provide the assigned file IDs without a department catalog.
  const departments = new Map(defaultDepartments.map((department) => [department.id, department]));
  for (const meeting of settings.meetings ?? []) {
    for (const file of meeting.files) {
      if (file.category !== '별첨') continue;
      const id = attachmentDepartment(file);
      if (!departments.has(id)) departments.set(id, { id, name: id });
    }
  }
  return [...departments.values()];
}
