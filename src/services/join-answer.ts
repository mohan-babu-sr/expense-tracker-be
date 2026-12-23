import { Group } from '../models/group.model';
import type { UserDoc } from '../models/user.model';
import { joinAnswerMail } from './mail-templates';
import { sendMail } from './mailer';

/**
 * Tells someone how their join request ended (v18.4, R91 AC2, design §51.1). Not waited for, and a failure is only logged:
 * the answer itself never depends on an email. No address on the account → nothing.
 */
export function tellJoinAnswer(email: string | null, groupName: string, answer: 'approved' | 'declined', accountKept = true): void {
  if (email) void sendMail(joinAnswerMail(email, groupName, answer, accountKept), { required: false });
}

export async function groupNameOf(user: Pick<UserDoc, 'groupId'>): Promise<string> {
  return (await Group.findById(user.groupId, 'name'))?.name ?? 'the group';
}
