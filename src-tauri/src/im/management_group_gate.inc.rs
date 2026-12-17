if msg.source_type == ImSourceType::Group && command.is_some() {
    // Owner management commands stay silent in groups, except
    // `/team`: explain that switching is private-only instead
    // of silently dropping the request.
    if command == Some("/team") {
        let _ = send_immediate_reply(
            adapter_for_reply.as_ref(),
            &msg,
            team_commands::GROUP_PRIVATE_ONLY_ERROR,
        )
        .await;
    } else {
        complete_immediate_without_reply(adapter_for_reply.as_ref(), &msg)
            .await;
    }
    continue;
}
