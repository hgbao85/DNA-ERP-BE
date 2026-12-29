import { Prisma, SteelSubGroup } from '../../generated/prisma/client';
import { MATERIAL_GROUP_SYSTEM_KEYS } from '../constants/material-group-system-keys.constant';

/** Sắt cắt bằng phần mềm; nhóm con để trống tính như sắt phần mềm. */
export const SOFTWARE_STEEL_WHERE = {
  materialGroup: { systemKey: MATERIAL_GROUP_SYSTEM_KEYS.STEEL_BAR },
  OR: [{ steelSubGroup: null }, { steelSubGroup: SteelSubGroup.SOFTWARE }],
} satisfies Prisma.MaterialWhereInput;
