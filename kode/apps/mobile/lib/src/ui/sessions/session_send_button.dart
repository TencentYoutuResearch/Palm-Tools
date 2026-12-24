import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../dsh_vector_icon.dart';

/// What the composer's primary button does with the current draft.
enum SessionCommitKind {
  /// Deliver now: the session is idle, or the desktop decides for a busy one.
  send,

  /// Add behind the running turn.
  queue,

  /// Cut into the running turn.
  steer,

  /// Save the queued message being edited.
  saveEdit,
}

/// A draft always takes priority over remote work. An empty working composer
/// exposes a real interrupt affordance instead of a non-actionable spinner.
class SessionSendButton extends StatelessWidget {
  final bool working;
  final String text;
  final VoidCallback onSend;

  /// Long-press complement of [commitKind] between queue and steer. It acts on
  /// this submission alone and leaves the session's default untouched.
  final VoidCallback? onComplementarySend;
  final VoidCallback onStop;
  final bool stopping;
  final bool circular;

  /// Ready attachments make an empty draft sendable.
  final bool hasAttachments;

  /// Attachments still uploading hold Send back.
  final bool attachmentsPending;

  /// A model switch in flight holds Send back, as it does the submit itself.
  final bool modelBusy;
  final SessionCommitKind commitKind;

  const SessionSendButton({
    super.key,
    required this.working,
    required this.text,
    required this.onSend,
    required this.onStop,
    this.onComplementarySend,
    this.stopping = false,
    this.circular = false,
    this.hasAttachments = false,
    this.attachmentsPending = false,
    this.modelBusy = false,
    this.commitKind = SessionCommitKind.send,
  });

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final hasDraft = text.trim().isNotEmpty || hasAttachments;
    final canSend = hasDraft && !attachmentsPending && !modelBusy;
    final saving = commitKind == SessionCommitKind.saveEdit;
    // Stop stays available for every running session, including the ones that
    // cannot steer; only a draft follows the commit kind.
    final showStop = working && !hasDraft && !saving;
    final Widget icon;
    final String label;
    final VoidCallback? onPressed;
    final VoidCallback? onLongPress;
    if (stopping) {
      icon = _progressRing(context);
      label = s.stoppingAgent;
      onPressed = null;
      onLongPress = null;
    } else if (saving) {
      icon = const DshVectorIcon(
        DshGlyph.checkOutline,
        size: 20,
        strokeWidth: 1.85,
      );
      label = s.saveQueuedMessage;
      onPressed = canSend ? onSend : null;
      onLongPress = null;
    } else if (showStop) {
      icon = const Icon(Icons.stop_rounded, size: 20);
      label = s.stopAgent;
      onPressed = onStop;
      onLongPress = null;
    } else if (!canSend) {
      icon = _sendUpIcon;
      label = attachmentsPending && hasDraft
          ? s.waitingForAttachments
          : s.sendMessage;
      onPressed = null;
      onLongPress = null;
    } else {
      final steer = commitKind == SessionCommitKind.steer;
      icon = steer ? _steerIcon : _sendUpIcon;
      label = switch (commitKind) {
        SessionCommitKind.queue => s.queueMessage,
        SessionCommitKind.steer => s.steerMessage,
        _ => s.sendMessage,
      };
      onPressed = onSend;
      onLongPress = onComplementarySend;
    }
    return Semantics(
      button: true,
      enabled: onPressed != null || onLongPress != null,
      label: label,
      onTap: onPressed,
      onLongPress: onLongPress,
      onLongPressHint: onLongPress == null
          ? null
          : (commitKind == SessionCommitKind.steer
                ? s.longPressToQueueHint
                : s.longPressToSteerHint),
      excludeSemantics: true,
      child: Tooltip(
        message: label,
        // A long press is the complementary action, not a request for help.
        triggerMode: onLongPress == null
            ? TooltipTriggerMode.longPress
            : TooltipTriggerMode.manual,
        child: GestureDetector(
          onLongPress: onLongPress,
          child: SizedBox(
            width: 40,
            height: 40,
            child: FilledButton(
              onPressed: onPressed,
              style: FilledButton.styleFrom(
                elevation: 0,
                padding: EdgeInsets.zero,
                shape: circular
                    ? const CircleBorder()
                    : RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(13),
                      ),
              ),
              child: icon,
            ),
          ),
        ),
      ),
    );
  }

  static Widget _progressRing(BuildContext context) => SizedBox(
    width: 18,
    height: 18,
    child: CircularProgressIndicator(
      strokeWidth: 2,
      color: Theme.of(context).colorScheme.primary,
      value: MediaQuery.disableAnimationsOf(context) ? 0.75 : null,
    ),
  );

  static const _sendUpIcon = DshVectorIcon(
    DshGlyph.sendUpOutline,
    size: 20,
    strokeWidth: 1.75,
  );
  static const _steerIcon = DshVectorIcon(
    DshGlyph.steerSend,
    size: 20,
    strokeWidth: 1.75,
  );
}
