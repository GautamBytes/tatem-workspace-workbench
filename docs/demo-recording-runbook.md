# Local browser verification

Start the server with a separate TATEM_WORKBENCH_DB, then choose **Reset demo**. Use the synthetic reservation and the built-in provider. No mail account is required.

1. **Handoffs** · Select **Simulate offline conflict**. Devon’s unsynced draft should remain visible while Maya owns the reply. Convert it to an internal note and verify the guest reply count stays zero. To test separate devices, use two isolated profiles. Draft offline as Devon, claim online as Maya, then reconnect Devon.
2. **Outbox** · Select **Drop after acceptance**. The provider should show a single copy even before confirmation. Use **Restart & reconcile** and confirm the original message ID is matched without resending.
3. **Rules** · Switch to Maya (Lead), open Rules, and check the broad preview. Choose **Keep overdue invoices in Important**. Three routine messages should move and invoice 8841 should stay. Apply and undo. Edit the prompt to verify the Apply action requires another preview.

Use Cmd+K for commands or 1, 2 and 3 outside text fields to switch views. Reset demo restores Maya and the original inbox.
