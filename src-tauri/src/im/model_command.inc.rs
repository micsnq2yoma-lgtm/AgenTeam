if command == Some("/model") {
    let link = agent_link_for_loop.read().await.clone();
    let Some(link) = link else {
        let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, "当前渠道未绑定 Agent，无法选择模型。").await;
        continue;
    };
    let check = |peer: Option<&str>| {
        config_store::check_private_model_turn(&session_key, &link.agent_id, &link.channel_id, peer)
    };
    let arg = match config_store::model_argument(&text, &session_key, || check(None)) {
        Ok(arg) => arg,
        Err(error) => {
            let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
            continue;
        }
    };
    let (client, session_id, workspace) = {
        let router = router_clone.lock().await;
        (router.http_client().clone(), router.get_peer_session(&session_key).filter(|peer| peer.metadata_indexed).map(|peer| peer.session_id.clone()), router.peer_session_workspace(&session_key).unwrap_or_else(|| router.default_workspace_path()).to_string_lossy().to_string())
    };
    // The router may have been contended while the roster changed.
    let recheck = || check(session_id.as_deref());
    if let Err(error) = recheck() {
        let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
        continue;
    }
    if arg.is_empty() {
        if session_id.is_some() {
            let lock = { let mut locks = peer_locks_for_loop.lock().await; locks.entry(session_key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone() };
            let fence = lock.lock().await;
            if let Err(error) = recheck() {
                drop(fence);
                let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                continue;
            }
            let result = model_commands::ensure_peer_snapshot(&router_clone, &health_clone, &manager_clone, &session_key).await;
            drop(fence);
            if let Err(error) = result {
                let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                continue;
            }
            if let Err(error) = recheck() {
                let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                continue;
            }
        }
        match model_commands::read_menu(&client, &manager_clone, &link.agent_id, session_id.as_deref()).await {
            Ok((menu, reply)) => {
                // The roster can change during the asynchronous menu request.
                if let Err(error) = recheck() {
                    let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                    continue;
                }
                if send_immediate_reply(adapter_for_reply.as_ref(), &msg, &reply).await.is_ok() {
                    let mut menus = interaction_menus_for_loop.lock().await;
                    if let Err(error) = recheck() {
                        drop(menus);
                        let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                        continue;
                    }
                    menus.model_menus.insert(session_key.clone(), menu);
                }
            }
            Err(error) => { let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await; }
        }
    } else {
        let existing_model_menu = {
            let menus = interaction_menus_for_loop.lock().await;
            if let Err(error) = recheck() {
                drop(menus);
                let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                continue;
            }
            let menu = menus.model_menus.get(&session_key);
            // A stale menu can point to a different session. Check it before copying any options.
            let cached_id = menu.and_then(|menu| menu.session_id.as_deref());
            if let Some(id) = cached_id.filter(|id| Some(*id) != session_id.as_deref()) {
                if let Err(error) = check(Some(id)) {
                    drop(menus);
                    let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                    continue;
                }
            }
            menu.cloned()
        };
        let result = match existing_model_menu {
            Some(menu) => match model_commands::resolve_menu_option(&menu, arg) {
                Ok(option) => model_commands::select_model(model_commands::SelectionContext {
                    app: &app_clone, manager: &manager_clone, router: &router_clone, health: &health_clone,
                    peer_locks: &peer_locks_for_loop, session_key: &session_key, agent_id: &link.agent_id,
                    channel_id: &link.channel_id, workspace: &workspace,
                }, &menu, &option).await,
                Err(error) => Err(error),
            },
            None => Err("请先发送 /model 查看列表，再按序号选择模型。".to_string()),
        };
        // A conflict detected under the selection fence must leave the menu intact,
        // even if the roster changes again before we take the menu lock.
        if matches!(&result, Err(error) if error == crate::employee_store::AMBIGUOUS_SESSION) {
            let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, crate::employee_store::AMBIGUOUS_SESSION).await;
            continue;
        }
        {
            let mut menus = interaction_menus_for_loop.lock().await;
            if let Err(error) = recheck() {
                drop(menus);
                let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &error).await;
                continue;
            }
            menus.model_menus.remove(&session_key);
        }
        let reply = result.unwrap_or_else(|error| format!("模型操作未完全成功：{error}"));
        let _ = send_immediate_reply(adapter_for_reply.as_ref(), &msg, &reply).await;
    }
    continue;
}
