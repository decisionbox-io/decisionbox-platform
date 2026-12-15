'use client';

import { useState } from 'react';
import { ActionIcon, Group, Text, TextInput, Tooltip } from '@mantine/core';
import { IconThumbUp, IconThumbUpFilled, IconThumbDown, IconThumbDownFilled } from '@tabler/icons-react';
import { api, clampToCodePoints, FeedbackTargetType, MAX_FEEDBACK_COMMENT_LEN, TargetFeedback } from '@/lib/api';
import { usePermissions } from '@/components/PermissionProvider';

interface FeedbackButtonsProps {
  projectId?: string;
  discoveryId: string;
  targetType: FeedbackTargetType;
  targetId: string;
  // Absent (undefined) for a finding nobody has rated, which is what every
  // list page's feedbackMap lookup yields; null once a rating is withdrawn.
  feedback?: TargetFeedback | null;
  onUpdate?: (feedback: TargetFeedback | null) => void;
}

/**
 * The thumbs on a finding.
 *
 * A rating belongs to its author, so this draws two different things at once:
 * whether *you* rated the finding (the filled thumb) and how many readers
 * rated it each way (the counts). They are not the same fact — a finding eight
 * colleagues liked is not one you liked — and the component used to conflate
 * them because the API could only report one shared rating per finding.
 *
 * Clicking the thumb you already chose withdraws your rating. Clicking the
 * other replaces it.
 */
export default function FeedbackButtons({ projectId, discoveryId, targetType, targetId, feedback, onUpdate }: FeedbackButtonsProps) {
  const { can } = usePermissions();
  const [current, setCurrent] = useState<TargetFeedback | null>(feedback || null);
  // Held EXACTLY as it arrives, undefined included. Normalising it to null
  // here while the prop stays undefined makes the comparison below true on
  // every render, and the setters then re-trigger rendering until React throws
  // "Too many re-renders" — on the commonest input there is, since
  // feedbackMap[key] is undefined for every finding nobody has rated yet.
  const [lastProp, setLastProp] = useState<TargetFeedback | null | undefined>(feedback);
  const [showComment, setShowComment] = useState(false);
  const [comment, setComment] = useState('');
  const [loading, setLoading] = useState(false);
  // Set once a write of ours has come back. After that the local state is the
  // newer truth and an arriving prop is ignored — see the sync below.
  const [written, setWritten] = useState(false);

  // The component holds the rating locally so a click shows immediately on the
  // pages that pass no onUpdate — but the prop can arrive AFTER the first
  // paint. The project insight and recommendation lists fetch each run's
  // feedback without awaiting it, so the rows render before any of it lands;
  // held in state alone, the thumbs would stay blank until clicked.
  //
  // Adjusted during render rather than in an effect: React's own pattern for
  // "a prop changed, reset the state derived from it", and it avoids the extra
  // render pass an effect would cost on every row.
  if (feedback !== lastProp) {
    setLastProp(feedback);
    // Not after one of our own writes has landed. The project insight and
    // recommendation lists render before their per-run feedback requests
    // finish, so a reader who votes quickly can have the response to an
    // EARLIER GET arrive afterwards — and taking it would put the stale
    // snapshot back: the thumb unfills, the totals go backwards, and the next
    // click submits again instead of withdrawing. Our write's response is the
    // server's answer to the later request, so it wins.
    //
    // lastProp is still recorded either way, or this comparison stays true and
    // re-renders forever.
    if (!written) setCurrent(feedback || null);
  }

  const mine = current?.mine?.rating ?? null;
  const likes = current?.likes ?? 0;
  const dislikes = current?.dislikes ?? 0;

  const apply = (result: TargetFeedback) => {
    setCurrent(result);
    setWritten(true);
    onUpdate?.(result);
  };

  const handleVote = async (rating: 'like' | 'dislike') => {
    if (loading) return;

    // Clicking your own rating takes it back.
    if (mine === rating) {
      setLoading(true);
      try {
        apply(await api.withdrawFeedback(discoveryId, { target_type: targetType, target_id: targetId }));
        setShowComment(false);
        setComment('');
      } catch { /* ignore */ }
      setLoading(false);
      return;
    }

    // Disliking asks why first.
    if (rating === 'dislike' && !showComment) {
      setShowComment(true);
      return;
    }

    setLoading(true);
    try {
      apply(await api.submitFeedback(discoveryId, {
        project_id: projectId,
        target_type: targetType,
        target_id: targetId,
        rating,
        comment: rating === 'dislike' ? comment : undefined,
      }));
      setShowComment(false);
      setComment('');
    } catch { /* ignore */ }
    setLoading(false);
  };

  // "Useful (8)" is the finding's tally; "You marked this useful" is yours.
  const label = (rating: 'like' | 'dislike', verb: string, count: number) => {
    const tally = count > 0 ? ` (${count})` : '';
    return mine === rating ? `You marked this ${verb} — click to undo` : `${verb === 'useful' ? 'Useful' : 'Not useful'}${tally}`;
  };

  // A reader who may not rate findings still sees how others rated this one,
  // but gets no thumbs to press: the API would refuse the vote.
  if (!can('feedback.give', 'viewer')) {
    if (likes === 0 && dislikes === 0) return null;
    return (
      <Group gap={4} wrap="nowrap">
        {likes > 0 && <Text size="xs" c="dimmed" aria-label={`${likes} found this useful`}><IconThumbUp size={12} /> {likes}</Text>}
        {dislikes > 0 && <Text size="xs" c="dimmed" aria-label={`${dislikes} found this not useful`}><IconThumbDown size={12} /> {dislikes}</Text>}
      </Group>
    );
  }

  return (
    <Group gap={4} wrap="nowrap" onClick={(e) => e.preventDefault()}>
      <Tooltip label={label('like', 'useful', likes)} withArrow position="top">
        <ActionIcon variant="subtle" size="sm" color={mine === 'like' ? 'green' : 'gray'}
          aria-label={label('like', 'useful', likes)}
          onClick={() => handleVote('like')} loading={loading && !showComment}>
          {mine === 'like' ? <IconThumbUpFilled size={14} /> : <IconThumbUp size={14} />}
        </ActionIcon>
      </Tooltip>
      {likes > 0 && <Text size="xs" c="dimmed" aria-label={`${likes} found this useful`}>{likes}</Text>}

      <Tooltip label={label('dislike', 'not useful', dislikes)} withArrow position="top">
        <ActionIcon variant="subtle" size="sm" color={mine === 'dislike' ? 'red' : 'gray'}
          aria-label={label('dislike', 'not useful', dislikes)}
          onClick={() => handleVote('dislike')} loading={loading && showComment}>
          {mine === 'dislike' ? <IconThumbDownFilled size={14} /> : <IconThumbDown size={14} />}
        </ActionIcon>
      </Tooltip>
      {dislikes > 0 && <Text size="xs" c="dimmed" aria-label={`${dislikes} found this not useful`}>{dislikes}</Text>}

      {showComment && mine !== 'dislike' && (
        <Group gap={4} wrap="nowrap">
          {/* Capped at the server's own bound: a longer comment is refused,
              and the refusal loses the rating with it — with nowhere here to
              say why. No native maxLength, because it counts UTF-16 units and
              the server counts code points, so it would cut a comment the API
              would have accepted. */}
          <TextInput size="xs" placeholder="What was wrong? (optional)" value={comment}
            onChange={(e) => setComment(clampToCodePoints(e.currentTarget.value, MAX_FEEDBACK_COMMENT_LEN))}
            onKeyDown={(e) => { if (e.key === 'Enter') handleVote('dislike'); }}
            style={{ width: 200 }} />
          <Text size="xs" c="blue" style={{ cursor: 'pointer', whiteSpace: 'nowrap' }}
            onClick={() => handleVote('dislike')}>Submit</Text>
          <Text size="xs" c="dimmed" style={{ cursor: 'pointer' }}
            onClick={() => setShowComment(false)}>Cancel</Text>
        </Group>
      )}
    </Group>
  );
}
