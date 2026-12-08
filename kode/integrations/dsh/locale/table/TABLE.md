# Kode UI 多语言文案表

本文件由 `npm run i18n:table` 从 [`messages.json`](messages.json) 生成，请勿手工编辑。
每行是一条中文源文案（同时是 Client locale 字典的 key），每列是一种语言。

适配新语言：在 `messages.json` 的 `$languages` / `$labels` 中加入语言 id 与显示名，
按需补各行的该语言列（缺列的行自动回退到 `en`，不会显示字典 key），
然后运行 `npm run i18n:check && npm run i18n:table && npm run build:client`。
字典由 `scripts/build-agent-client.js` 注入 `lib/agent-client.js`，运行时通过
`ctx.locale.register('kode', …)` 注册；切换语言时 slot 组件与 `useKodeLocale()` 订阅者即时刷新。

## 语言覆盖度

| 语言 | 显示名 | 已译 / 源文案 | 覆盖 |
| --- | --- | --- | --- |
| zh | 中文 | 1558 / 1558 | 100.0% |
| en | English | 1558 / 1558 | 100.0% |
| ja | 日本語 | 401 / 1558 | 25.7% |
| es | Español | 401 / 1558 | 25.7% |
| fr | Français | 401 / 1558 | 25.7% |
| de | Deutsch | 401 / 1558 | 25.7% |
| ru | Русский | 401 / 1558 | 25.7% |
| pt | Português (Brasil) | 401 / 1558 | 25.7% |

源文案 1558 条；Client 源码中尚未收录的中文文案 0 条，逐项见 [COVERAGE.md](COVERAGE.md)。

## 文案对照表

| 源文案（zh / key） | en | ja | es | fr | de | ru | pt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 取消 | Cancel | キャンセル | Cancelar | Annuler | Abbrechen | Отмена | Cancelar |
| 关闭 | Close | 閉じる | Cerrar | Fermer | Schließen | Закрыть | Fechar |
| 运行中 | Running | 実行中 | En ejecución | En cours d’exécution | Läuft | Выполняется | Em execução |
| 进行中 | In progress | 進行中 | En curso | En cours | In Bearbeitung | В процессе | Em andamento |
| 已复制 | Copied | コピー済み | Copiado | Copié | Kopiert | Скопировано | Copiado |
| 保存 | Save | 保存 | Guardar | Enregistrer | Speichern | Сохранить | Salvar |
| 移除 | Remove | 取り除く | Quitar | Retirer | Entfernen | Убрать | Remover |
| 已完成 | Completed | 完了 | Completado | Terminé | Abgeschlossen | Завершено | Concluído |
| 编辑 | Edit | 編集 | Editar | Modifier | Bearbeiten | Редактировать | Editar |
| 失败 | Failed | 失敗 | Fallido | Échec | Fehlgeschlagen | Ошибка | Falhou |
| 自定义 | Custom | カスタム | Personalizado | Personnalisé | Benutzerdefiniert | Пользовательский | Personalizado |
| 保存中… | Saving… | 保存中… | Guardando… | Enregistrement… | Wird gespeichert… | Сохранение… | Salvando… |
| 此计算机 | This computer | このコンピューター | Este equipo | Cet ordinateur | Dieser Computer | Этот компьютер | Este computador |
| 打开会话 | Open session | セッションを開く | Abrir sesión | Ouvrir la session | Sitzung öffnen | Открыть сессию | Abrir sessão |
| 发送 | Send | 送信 | Enviar | Envoyer | Senden | Отправить | Enviar |
| 复制 | Copy | コピー | Copiar | Copier | Kopieren | Копировать | Copiar |
| 共享记忆 | Shared memory | 共有メモリ | Memoria compartida | Mémoire partagée | Gemeinsames Gedächtnis | Общая память | Memória compartilhada |
| 会话通信 | Session messaging | セッション通信 | Mensajería entre sesiones | Messagerie entre sessions | Sitzungskommunikation | Обмен сообщениями между сессиями | Mensagens entre sessões |
| 伙伴 | Partner | パートナー | Compañero | Partenaire | Partner | Партнёр | Parceiro |
| 技能 | Skill | スキル | Habilidades | Compétences | Skills | Навыки | Habilidades |
| 默认 | Default | デフォルト | Predeterminado | Par défaut | Standard | По умолчанию | Padrão |
| 默认工作区 | Default workspace | 既定のワークスペース | Espacio de trabajo predeterminado | Espace de travail par défaut | Standard-Arbeitsbereich | Рабочее пространство по умолчанию | Espaço de trabalho padrão |
| 收起 | Collapse | 折りたたむ | Contraer | Réduire | Einklappen | Свернуть | Recolher |
| 刷新 | Refresh | 更新 | Actualizar | Actualiser | Aktualisieren | Обновить | Atualizar |
| 添加 | Add | 追加 | Añadir | Ajouter | Hinzufügen | Добавить | Adicionar |
| 推理强度 | Reasoning effort | 推論レベル | Nivel de razonamiento | Niveau de raisonnement | Begründungsaufwand | Уровень рассуждений | Esforço de raciocínio |
| 已登录 | Signed in | ログイン済み | Sesión iniciada | Connecté | Angemeldet | Вы вошли | Conectado |
| 已合入 | Merged | マージ済み | Fusionado | Fusionné | Zusammengeführt | Объединено | Mesclado |
| 操作失败，请重试。 | Operation failed. Please try again. | 操作に失敗しました。もう一度お試しください。 | La operación ha fallado. Inténtalo de nuevo. | L’opération a échoué. Réessayez. | Vorgang fehlgeschlagen. Bitte erneut versuchen. | Операция не удалась. Повторите попытку. | A operação falhou. Tente novamente. |
| 待你处理 | Awaiting your action | 対応待ち | Pendiente de tu acción | En attente de votre action | Deine Bearbeitung erforderlich | Требует вашего действия | Aguardando sua ação |
| 等待中 | Waiting | 待機中 | En espera | En attente | Wartet | Ожидание | Aguardando |
| 连接器 | Connector | コネクタ | Conector | Connecteur | Konnektor | Коннектор | Conector |
| 默认模型 | Default model | デフォルトモデル | Modelo predeterminado | Modèle par défaut | Standard-Modell | Модель по умолчанию | Modelo padrão |
| 批准 | Approve | 承認 | Aprobar | Approuver | Genehmigen | Одобрить | Aprovar |
| 同步中… | Syncing… | 同期中… | Sincronizando… | Synchronisation… | Wird synchronisiert… | Синхронизация… | Sincronizando… |
| 同步主目录 | Sync primary directory | メインディレクトリを同期 | Sincronizar directorio principal | Synchroniser le répertoire principal | Hauptverzeichnis synchronisieren | Синхронизировать основной каталог | Sincronizar diretório principal |
| 未安装 | Not installed | 未インストール | No instalado | Non installé | Nicht installiert | Не установлено | Não instalado |
| 未登录 | Not signed in | 未ログイン | Sin iniciar sesión | Non connecté | Nicht angemeldet | Вы не вошли | Não conectado |
| 未命名会话 | Untitled session | 無題のセッション | Sesión sin título | Session sans titre | Unbenannte Sitzung | Сессия без названия | Sessão sem título |
| 已保存 | Saved | 保存済み | Guardado | Enregistré | Gespeichert | Сохранено | Salvo |
| 已同步 | Synced | 同期済み | Sincronizado | Synchronisé | Synchronisiert | Синхронизировано | Sincronizado |
| 主目录存在冲突脏文件，无法自动同步： | The primary directory has conflicting dirty files and can't be synced automatically: | メインディレクトリに競合する未コミットの変更があるため、自動同期できません： | El directorio principal contiene archivos modificados en conflicto y no se puede sincronizar automáticamente: | Le répertoire principal contient des fichiers modifiés en conflit et ne peut pas être synchronisé automatiquement : | Das Hauptverzeichnis enthält widersprüchliche, nicht committete Dateien und kann nicht automatisch synchronisiert werden: | Из-за конфликтующих несохранённых файлов в основном каталоге автоматическая синхронизация невозможна: | O diretório principal tem arquivos alterados em conflito e não pode ser sincronizado automaticamente: |
| 状态未知 | Unknown status | 状態不明 | Estado desconocido | État inconnu | Status unbekannt | Состояние неизвестно | Estado desconhecido |
| 子会话 | Child session | 子セッション | Sesión hija | Session enfant | Untersitzung | Дочерняя сессия | Sessão filha |
| Git 变更 | Git changes | Git の変更 | Cambios de Git | Modifications Git | Git-Änderungen | Изменения Git | Alterações do Git |
| Kode 设置 | Kode settings | Kode 設定 | Configuración de Kode | Paramètres Kode | Kode-Einstellungen | Настройки Kode | Configurações do Kode |
| 本地目录 | Local directory | ローカルディレクトリ | Directorio local | Répertoire local | Lokales Verzeichnis | Локальный каталог | Diretório local |
| 编辑目标 | Edit goal | 目標を編集 | Editar objetivo | Modifier l’objectif | Ziel bearbeiten | Изменить цель | Editar objetivo |
| 此设备 | This device | このデバイス | Este dispositivo | Cet appareil | Dieses Gerät | Это устройство | Este dispositivo |
| 待配置 | Awaiting setup | 設定待ち | Pendiente de configuración | À configurer | Noch zu konfigurieren | Требует настройки | Aguardando configuração |
| 登录 | Sign in | ログイン | Iniciar sesión | Se connecter | Anmelden | Войти | Entrar |
| 登录方式 | Sign-in method | ログイン方法 | Método de inicio de sesión | Méthode de connexion | Anmeldemethode | Способ входа | Método de login |
| 动态 | Dynamic | 動的 | Dinámico | Dynamique | Dynamisch | Динамичный | Dinâmico |
| 更新 | Update | 更新 | Actualizar | Mettre à jour | Aktualisieren | Обновить | Atualizar |
| 工作区 | Workspace | ワークスペース | Espacio de trabajo | Espace de travail | Arbeitsbereich | Рабочее пространство | Espaço de trabalho |
| 关注任务 | Watched task | ウォッチ中のタスク | Tarea en seguimiento | Tâche suivie | Überwachte Aufgabe | Отслеживаемая задача | Tarefa acompanhada |
| 恢复默认 | Reset to default | デフォルトに戻す | Restablecer valores predeterminados | Rétablir les valeurs par défaut | Auf Standard zurücksetzen | Восстановить по умолчанию | Restaurar padrões |
| 会话消息 | Session messages | セッションメッセージ | Mensajes de la sesión | Messages de la session | Sitzungsnachrichten | Сообщения сессии | Mensagens da sessão |
| 计划中 | Planned | 計画中 | Planificado | Planifié | Geplant | Запланировано | Planejado |
| 拒绝 | Reject | 拒否 | Rechazar | Refuser | Ablehnen | Отклонить | Recusar |
| 可清理 | Cleanable | クリーンアップ可 | Limpiable | À nettoyer | Bereinigbar | Можно очистить | Pode ser limpo |
| 名字 | Name | 名前 | Nombre | Nom | Name | Имя | Nome |
| 模型 | Model | モデル | Modelo | Modèle | Modell | Модель | Modelo |
| 默认分支 | Default branch | デフォルトブランチ | Rama predeterminada | Branche par défaut | Standard-Branch | Ветка по умолчанию | Branch padrão |
| 切回此设备 | Switch back to this device | このデバイスに切り替え | Volver a este dispositivo | Revenir à cet appareil | Zu diesem Gerät zurückwechseln | Вернуться к этому устройству | Voltar para este dispositivo |
| 去处理 | Handle | 対応する | Ir a gestionar | Aller traiter | Jetzt bearbeiten | Обработать | Tratar agora |
| 删除 | Delete | 削除 | Eliminar | Supprimer | Löschen | Удалить | Excluir |
| 搜索 | Search | 検索 | Buscar | Rechercher | Suchen | Поиск | Buscar |
| 头像与背景 | Avatar and background | アバターと背景 | Avatar y fondo | Avatar et fond | Avatar und Hintergrund | Аватар и фон | Avatar e fundo |
| 完成 | Done | 完了 | Completado | Terminé | Fertig | Готово | Concluído |
| 无法读取目标主机的登录状态。 | Couldn't read the sign-in status of the target host. | 対象ホストのログイン状態を読み取れませんでした。 | No se pudo leer el estado de inicio de sesión del host de destino. | Impossible de lire l’état de connexion de l’hôte cible. | Der Anmeldestatus des Ziel-Hosts konnte nicht gelesen werden. | Не удалось прочитать состояние входа на целевом хосте. | Não foi possível ler o estado de login do Host de destino. |
| 系统通知 | System notifications | システム通知 | Notificaciones del sistema | Notifications système | Systembenachrichtigungen | Системные уведомления | Notificações do sistema |
| 显示名称 | Display name | 表示名 | Nombre visible | Nom affiché | Anzeigename | Отображаемое имя | Nome de exibição |
| 已修改 | Modified | 変更済み | Modificado | Modifié | Geändert | Изменено | Modificado |
| 暂无输出记录。 | No output records yet. | 出力履歴はまだありません。 | Aún no hay registros de salida. | Aucune sortie enregistrée pour l’instant. | Noch keine Ausgabeeinträge. | Записей о выводе пока нет. | Ainda não há registros de saída. |
| 正在创建伙伴… | Creating partner… | パートナーを作成中… | Creando compañero… | Création du partenaire… | Partner wird erstellt… | Создание партнёра… | Criando parceiro… |
| 正在打开… | Opening… | 開いています… | Abriendo… | Ouverture… | Wird geöffnet… | Открытие… | Abrindo… |
| 正在读取… | Reading… | 読み込み中… | Leyendo… | Lecture… | Wird gelesen… | Чтение… | Lendo… |
| 中断 | Interrupt | 中断 | Interrumpir | Interrompre | Unterbrechen | Прервать | Interromper |
| 自定义会话命名规则 | Custom session naming rule | カスタムのセッション命名ルール | Regla de nomenclatura de sesiones personalizada | Règle de nommage personnalisée des sessions | Benutzerdefinierte Regel für die Sitzungsbenennung | Пользовательское правило именования сессий | Regra personalizada de nomenclatura de sessões |
| Subagent 通知 | Subagent notification | Subagent 通知 | Notificación de Subagent | Notification Subagent | Subagent-Benachrichtigung | Уведомление Subagent | Notificação de Subagent |
| /tmp 临时目录 | /tmp temp directory | /tmp 一時ディレクトリ | Directorio temporal /tmp | Répertoire temporaire /tmp | /tmp-Tempverzeichnis | Временный каталог /tmp | Diretório temporário /tmp |
| 安装 | Install | インストール | Instalar | Installer | Installieren | Установить | Instalar |
| 绑定 PalmX | Link PalmX | PalmX を連携 | Vincular PalmX | Associer PalmX | PalmX verknüpfen | Привязать PalmX | Vincular PalmX |
| 背景显示已关闭 | Background display is off | 背景表示はオフです | La visualización del fondo está desactivada | L’affichage du fond est désactivé | Hintergrundanzeige ist aus | Отображение фона отключено | Exibição do fundo desativada |
| 编辑后批准 | Edit and approve | 編集して承認 | Editar y aprobar | Modifier puis approuver | Bearbeiten und genehmigen | Изменить и одобрить | Editar e aprovar |
| 编辑伙伴 | Edit partner | パートナーを編集 | Editar compañero | Modifier le partenaire | Partner bearbeiten | Редактировать партнёра | Editar parceiro |
| 不发 | Don't send | 送信しない | No enviar | Ne pas envoyer | Nicht senden | Не отправлять | Não enviar |
| 不同意 | Reject | 同意しない | Rechazar | Refuser | Ablehnen | Отклонить | Rejeitar |
| 不支持 | Not supported | 非対応 | No compatible | Non pris en charge | Nicht unterstützt | Не поддерживается | Sem suporte |
| 查找会话 | Find session | セッションを検索 | Buscar sesiones | Rechercher des sessions | Sitzungen suchen | Поиск сессий | Buscar sessões |
| 常规 | General | 一般 | General | Général | Allgemein | Общие | Geral |
| 处理中… | Processing… | 処理中… | Procesando… | Traitement… | Wird verarbeitet… | Обработка… | Processando… |
| 创建头像与背景 | Create avatar and background | アバターと背景を作成 | Crear avatar y fondo | Créer l’avatar et le fond | Avatar und Hintergrund erstellen | Создать аватар и фон | Criar avatar e fundo |
| 创建项目 | Create project | プロジェクトを作成 | Crear proyecto | Créer un projet | Projekt erstellen | Создать проект | Criar projeto |
| 创建项目… | Create project… | プロジェクトを作成中… | Crear proyecto… | Création du projet… | Projekt wird erstellt… | Создание проекта… | Criar projeto… |
| 创建协作会话 | Create collaboration session | 連携セッションを作成 | Crear sesión de colaboración | Créer une session de collaboration | Kollaborationssitzung erstellen | Создать сессию для совместной работы | Criar sessão de colaboração |
| 创建中… | Creating… | 作成中… | Creando… | Création… | Wird erstellt… | Создание… | Criando… |
| 此计算机的 Host 尚不支持自动恢复，请先更新并重启 Web Host 和 Kode 服务。 | The Host on this computer doesn't support automatic recovery yet. Update and restart Web Host and the Kode service first. | このコンピューターの Host は自動復旧にまだ対応していません。先に Web Host と Kode サービスを更新して再起動してください。 | El Host de este equipo aún no admite la recuperación automática. Actualiza y reinicia Web Host y el servicio de Kode primero. | Le Host de cet ordinateur ne prend pas encore en charge la récupération automatique. Mettez à jour puis redémarrez Web Host et le service Kode. | Der Host auf diesem Computer unterstützt die automatische Wiederherstellung noch nicht. Aktualisiere zuerst Web Host und den Kode-Dienst und starte sie neu. | Host на этом компьютере пока не поддерживает автоматическое восстановление. Сначала обновите и перезапустите Web Host и службу Kode. | O Host deste computador ainda não oferece recuperação automática. Atualize e reinicie o Web Host e o serviço Kode primeiro. |
| 打开 | Open | 開く | Abrir | Ouvrir | Öffnen | Открыть | Abrir |
| 打开 Worktree 管理页 | Open Worktree management page | Worktree 管理ページを開く | Abrir la página de gestión de Worktree | Ouvrir la page de gestion des Worktree | Worktree-Verwaltungsseite öffnen | Открыть страницу управления Worktree | Abrir a página de gerenciamento de Worktree |
| 代码评审 | Code review | コードレビュー | Revisión de código | Revue de code | Code-Review | Проверка кода | Revisão de código |
| 待同步 | Awaiting sync | 同期待ち | Pendiente de sincronización | À synchroniser | Synchronisierung ausstehend | Ожидает синхронизации | Aguardando sincronização |
| 单聊 | Direct chat | 1対1チャット | Chat individual | Conversation individuelle | Einzelchat | Личный чат | Chat individual |
| 当前会话 | Current session | 現在のセッション | Sesión actual | Session actuelle | Aktuelle Sitzung | Текущая сессия | Sessão atual |
| 登录 DSH 账号 | Sign in to DSH account | DSH アカウントでログイン | Iniciar sesión con cuenta DSH | Se connecter au compte DSH | Mit DSH-Konto anmelden | Войти в аккаунт DSH | Entrar na conta DSH |
| 登录中… | Signing in… | ログイン中… | Iniciando sesión… | Connexion… | Anmeldung läuft… | Вход… | Entrando… |
| 等待操作 | Awaiting action | 操作待ち | En espera de acción | En attente d’une action | Wartet auf Aktion | Ожидает действия | Aguardando ação |
| 等待会话回复 | Wait for session reply | セッションの返信を待機 | Esperando respuesta de la sesión | En attente d’une réponse de la session | Wartet auf Antwort der Sitzung | Ожидает ответа сессии | Aguardando resposta da sessão |
| 读取会话消息 | Read session messages | セッションのメッセージを読み取り | Leer mensajes de la sesión | Lire les messages de la session | Sitzungsnachrichten lesen | Читать сообщения сессии | Ler mensagens da sessão |
| 读取中… | Reading… | 読み込み中… | Leyendo… | Lecture… | Wird gelesen… | Чтение… | Lendo… |
| 对话定制 | Customize in chat | 会話でカスタマイズ | Personalizar en el chat | Personnaliser dans la conversation | Im Gespräch anpassen | Настроить в чате | Personalizar na conversa |
| 发送会话消息 | Send session message | セッションにメッセージを送信 | Enviar mensaje a la sesión | Envoyer un message à la session | Nachricht an Sitzung senden | Отправить сообщение в сессию | Enviar mensagem à sessão |
| 返回此设备 | Back to this device | このデバイスに戻る | Volver a este dispositivo | Retour à cet appareil | Zurück zu diesem Gerät | Назад к этому устройству | Voltar para este dispositivo |
| 废弃 | Deprecate | 廃止 | Marcar como obsoleto | Déprécier | Als veraltet markieren | Пометить устаревшим | Descontinuar |
| 服务状态 | Service status | サービス状態 | Estado del servicio | État du service | Dienststatus | Состояние сервиса | Estado do serviço |
| 复制地址 | Copy address | アドレスをコピー | Copiar dirección | Copier l’adresse | Adresse kopieren | Копировать адрес | Copiar endereço |
| 改动前询问 | Ask before changes | 変更前に確認 | Preguntar antes de modificar | Demander avant toute modification | Vor Änderungen fragen | Спрашивать перед изменениями | Perguntar antes de alterar |
| 更改 | Change | 変更 | Cambiar | Changer | Ändern | Изменить | Alterar |
| 工作目录 | Working directory | 作業ディレクトリ | Directorio de trabajo | Répertoire de travail | Arbeitsverzeichnis | Рабочий каталог | Diretório de trabalho |
| 工作区尚未就绪，请稍后重试。 | The workspace isn't ready yet, please try again later. | ワークスペースはまだ準備ができていません。しばらくしてからもう一度お試しください。 | El espacio de trabajo aún no está listo. Inténtalo de nuevo más tarde. | L’espace de travail n’est pas encore prêt. Réessayez plus tard. | Der Arbeitsbereich ist noch nicht bereit. Bitte versuche es später erneut. | Рабочее пространство ещё не готово. Повторите попытку позже. | O espaço de trabalho ainda não está pronto. Tente novamente mais tarde. |
| 关于 | About | 概要 | Acerca de | À propos | Über | Сведения | Sobre |
| 关注与定时 | Watches and schedules | ウォッチとスケジュール | Seguimiento y programación | Suivis et planifications | Überwachungen und Zeitpläne | Отслеживание и расписания | Acompanhamentos e agendamentos |
| 管理 SSH 主机… | Manage SSH hosts… | SSH ホストを管理… | Gestionar hosts SSH… | Gérer les hôtes SSH… | SSH-Hosts verwalten… | Управление SSH-хостами… | Gerenciar Hosts SSH… |
| 合回策略 | Merge-back policy | マージバック方針 | Política de reincorporación | Stratégie de réintégration | Rückführungsstrategie | Политика обратного слияния | Política de mesclagem de retorno |
| 回复会话 | Reply to session | セッションに返信 | Responder a la sesión | Répondre à la session | Auf Sitzung antworten | Ответить в сессии | Responder à sessão |
| 会话 | Session | セッション | Sesión | Session | Sitzung | Сессия | Sessão |
| 会话图片 | Session image | セッション画像 | Imagen de la sesión | Image de la session | Sitzungsbild | Изображение сессии | Imagem da sessão |
| 伙伴配置 | Partner settings | パートナー設定 | Configuración del compañero | Configuration du partenaire | Partnerkonfiguration | Настройки партнёра | Configuração do parceiro |
| 计划待批准 | Plan awaiting approval | 計画の承認待ち | Plan pendiente de aprobación | Plan en attente d’approbation | Plan wartet auf Genehmigung | План ожидает одобрения | Plano aguardando aprovação |
| 记忆审批 | Memory approval | メモリの承認 | Aprobación de memoria | Approbation de la mémoire | Gedächtnisfreigabe | Проверка памяти | Aprovação de memória |
| 技能上下文 | Skill context | スキルコンテキスト | Contexto de habilidades | Contexte des compétences | Skill-Kontext | Контекст навыков | Contexto de habilidades |
| 继续 | Continue | 続ける | Continuar | Continuer | Weiter | Продолжить | Continuar |
| 继续 Goal | Resume Goal | Goal を再開 | Reanudar Goal | Reprendre Goal | Goal fortsetzen | Продолжить Goal | Continuar Goal |
| 交接 | Handoff | 引き継ぎ | Traspaso | Transfert | Übergabe | Передача | Transferência |
| 交接会话 | Handoff session | セッションを引き継ぐ | Traspasar sesión | Transférer la session | Sitzung übergeben | Передать сессию | Transferir sessão |
| 交接会话到其他 Agent | Hand off session to another Agent | セッションを他の Agent に引き継ぐ | Traspasar sesión a otro Agent | Transférer la session à un autre Agent | Sitzung an anderen Agent übergeben | Передать сессию другому Agent | Transferir sessão para outro Agent |
| 角色说明 | Persona | 役割の説明 | Descripción del rol | Description du rôle | Rollenbeschreibung | Описание роли | Descrição do papel |
| 仅用于新会话。 | Applies to new sessions only. | 新しいセッションのみに適用されます。 | Solo para sesiones nuevas. | Uniquement pour les nouvelles sessions. | Nur für neue Sitzungen. | Только для новых сессий. | Apenas para novas sessões. |
| 静态 | Static | 静的 | Estático | Statique | Statisch | Статичный | Estático |
| 开始对话 | Start conversation | 会話を開始 | Iniciar conversación | Démarrer la conversation | Gespräch starten | Начать диалог | Iniciar conversa |
| 看板 | Board | ボード | Tablero | Tableau | Kanban-Board | Доска | Quadro |
| 可以改文件 | Can edit files | ファイルの変更可 | Puede modificar archivos | Peut modifier les fichiers | Dateien ändern erlaubt | Можно изменять файлы | Pode alterar arquivos |
| 空闲 | Idle | アイドル | Inactivo | Inactif | Leerlauf | Свободен | Ocioso |
| 快捷操作 | Quick actions | クイック操作 | Acciones rápidas | Actions rapides | Schnellaktionen | Быстрые действия | Ações rápidas |
| 拉黑 | Block | ブロック | Bloquear | Bloquer | Blockieren | В чёрный список | Bloquear |
| 来源标识 | Source ID | ソース ID | ID de origen | Identifiant de la source | Quell-ID | Идентификатор источника | ID de origem |
| 来源类型 | Source type | ソースの種類 | Tipo de origen | Type de source | Quelltyp | Тип источника | Tipo de origem |
| 离线保留时长 | Offline retention | オフライン保持期間 | Duración de retención sin conexión | Durée de conservation hors ligne | Offline-Aufbewahrungsdauer | Срок хранения офлайн | Duração da retenção offline |
| 连接失败 | Connection failed | 接続失敗 | Conexión fallida | Échec de la connexion | Verbindung fehlgeschlagen | Ошибка подключения | Falha na conexão |
| 连接中… | Connecting… | 接続中… | Conectando… | Connexion… | Wird verbunden… | Подключение… | Conectando… |
| 连接主机 | Connect host | ホストに接続 | Conectar host | Connecter l’hôte | Host verbinden | Подключить хост | Conectar Host |
| 刘海用量范围 | Notch usage range | ノッチの使用量範囲 | Rango de uso de la muesca | Plage d’utilisation de l’encoche | Nutzungsbereich der Notch | Диапазон использования в вырезе | Faixa de uso do notch |
| 默认 Agent | Default Agent | デフォルト Agent | Agent predeterminado | Agent par défaut | Standard-Agent | Agent по умолчанию | Agent padrão |
| 默认存放目录 | Default storage directory | 既定の保存ディレクトリ | Directorio de almacenamiento predeterminado | Répertoire de stockage par défaut | Standard-Speicherverzeichnis | Каталог хранения по умолчанию | Diretório de armazenamento padrão |
| 默认模型配置 | Default model settings | デフォルトモデル設定 | Configuración de modelo predeterminada | Configuration du modèle par défaut | Standard-Modellkonfiguration | Конфигурация модели по умолчанию | Configuração do modelo padrão |
| 默认图标 | Default icon | デフォルトアイコン | Icono predeterminado | Icône par défaut | Standard-Symbol | Значок по умолчанию | Ícone padrão |
| 内置能力 | Built-in capabilities | 組み込み機能 | Capacidades integradas | Fonctionnalités intégrées | Integrierte Fähigkeiten | Встроенные возможности | Recursos integrados |
| 配置主机 | Configure host | ホストを設定 | Configurar host | Configurer l’hôte | Host konfigurieren | Настроить хост | Configurar Host |
| 清除 Goal | Clear Goal | Goal をクリア | Borrar Goal | Effacer Goal | Goal löschen | Очистить Goal | Limpar Goal |
| 清理中… | Cleaning up… | クリーンアップ中… | Limpiando… | Nettoyage… | Wird bereinigt… | Очистка… | Limpando… |
| 请选择 | Please select | 選択してください | Selecciona una opción | Veuillez sélectionner | Bitte auswählen | Выберите | Selecione |
| 取消暂存 | Unstage | ステージングを解除 | Quitar del área de preparación | Désindexer | Staging aufheben | Убрать из индекса | Remover da área de preparação |
| 权限上限 | Permission ceiling | 権限の上限 | Límite de permisos | Plafond des autorisations | Berechtigungsobergrenze | Максимальный уровень прав | Limite de permissão |
| 确认应用 | Apply | 適用を確定 | Confirmar y aplicar | Confirmer l’application | Übernahme bestätigen | Подтвердить применение | Confirmar aplicação |
| 热门 | Popular | 人気 | Populares | Populaires | Beliebt | Популярные | Populares |
| 任务 | Task | タスク | Tarea | Tâche | Aufgabe | Задача | Tarefa |
| 日 | Sun | 日 | Dom | Dim | So | Вс | Dom |
| 删除配置 | Delete configuration | 設定を削除 | Eliminar configuración | Supprimer la configuration | Konfiguration löschen | Удалить конфигурацию | Excluir configuração |
| 删除任务 | Delete task | タスクを削除 | Eliminar tarea | Supprimer la tâche | Aufgabe löschen | Удалить задачу | Excluir tarefa |
| 设备 | Devices | デバイス | Dispositivo | Appareil | Gerät | Устройство | Dispositivo |
| 设置 | Settings | 設定 | Configuración | Paramètres | Einstellungen | Настройки | Configurações |
| 失效残留 | Stale leftover | 無効な残存項目 | Restos obsoletos | Résidus obsolètes | Ungültige Rückstände | Устаревшие остатки | Resíduos obsoletos |
| 收起输出 | Collapse output | 出力を折りたたむ | Contraer salida | Réduire la sortie | Ausgabe einklappen | Свернуть вывод | Recolher saída |
| 手机配对 | Mobile pairing | スマホとペアリング | Emparejamiento móvil | Appariement mobile | Handy-Kopplung | Сопряжение с телефоном | Pareamento com o celular |
| 手机与同步 | Mobile and sync | スマホと同期 | Móvil y sincronización | Mobile et synchronisation | Handy und Synchronisierung | Телефон и синхронизация | Celular e sincronização |
| 手机掌纹接力 | Mobile palm relay | スマホの掌紋リレー | Relevo de palma desde el móvil | Relais de paume via mobile | Palmabdruck-Weitergabe per Handy | Эстафета ладони через телефон | Revezamento de palma pelo celular |
| 刷新设备 | Refresh devices | デバイスを更新 | Actualizar dispositivos | Actualiser les appareils | Geräte aktualisieren | Обновить устройства | Atualizar dispositivos |
| 刷新中… | Refreshing… | 更新中… | Actualizando… | Actualisation… | Wird aktualisiert… | Обновление… | Atualizando… |
| 刷新状态 | Refresh status | 状態を更新 | Actualizar estado | Actualiser l’état | Status aktualisieren | Обновить состояние | Atualizar estado |
| 搜索项目 | Search projects | プロジェクトを検索 | Buscar proyectos | Rechercher des projets | Projekte suchen | Поиск проектов | Buscar projetos |
| 素材会话已创建，但暂时无法填入提示词，请稍后重试。 | The asset session was created, but the prompt can't be filled in right now. Please try again later. | 素材セッションは作成されましたが、現在プロンプトを入力できません。しばらくしてからもう一度お試しください。 | La sesión de recursos se ha creado, pero ahora mismo no se puede rellenar el prompt. Inténtalo de nuevo más tarde. | La session de ressources a été créée, mais le prompt ne peut pas être inséré pour l’instant. Réessayez plus tard. | Die Asset-Sitzung wurde erstellt, aber der Prompt kann gerade nicht eingefügt werden. Bitte versuche es später erneut. | Сессия для материалов создана, но пока не удаётся вставить запрос. Повторите попытку позже. | A sessão de material foi criada, mas não é possível preencher o prompt agora. Tente novamente mais tarde. |
| 素材会话已创建，输入框尚未就绪，请稍后重试。 | The asset session was created, but the input box isn't ready yet. Please try again later. | 素材セッションは作成されましたが、入力欄がまだ準備できていません。しばらくしてからもう一度お試しください。 | La sesión de recursos se ha creado, pero el cuadro de entrada aún no está listo. Inténtalo de nuevo más tarde. | La session de ressources a été créée, mais le champ de saisie n’est pas encore prêt. Réessayez plus tard. | Die Asset-Sitzung wurde erstellt, aber das Eingabefeld ist noch nicht bereit. Bitte versuche es später erneut. | Сессия для материалов создана, но поле ввода ещё не готово. Повторите попытку позже. | A sessão de material foi criada, mas o campo de entrada ainda não está pronto. Tente novamente mais tarde. |
| 提及名称（@handle） | Mention name (@handle) | メンション名（@handle） | Nombre de mención (@handle) | Nom de mention (@handle) | Erwähnungsname (@handle) | Имя упоминания (@handle) | Nome de menção (@handle) |
| 添加 SSH 主机 | Add SSH host | SSH ホストを追加 | Añadir host SSH | Ajouter un hôte SSH | SSH-Host hinzufügen | Добавить SSH-хост | Adicionar Host SSH |
| 添加来源 | Add source | ソースを追加 | Añadir origen | Ajouter une source | Quelle hinzufügen | Добавить источник | Adicionar origem |
| 通信未成功。 | Communication failed. | 通信に失敗しました。 | La comunicación ha fallado. | La communication a échoué. | Kommunikation fehlgeschlagen. | Обмен сообщениями не удался. | A comunicação falhou. |
| 同步 | Sync | 同期 | Sincronizar | Synchroniser | Synchronisieren | Синхронизировать | Sincronizar |
| 同步主目录失败。 | Failed to sync the primary checkout. | メインディレクトリの同期に失敗しました。 | No se pudo sincronizar el directorio principal. | Échec de la synchronisation du répertoire principal. | Das Hauptverzeichnis konnte nicht synchronisiert werden. | Не удалось синхронизировать основной каталог. | Falha ao sincronizar o diretório principal. |
| 投递失败 | Delivery failed | 配信失敗 | Entrega fallida | Échec de la livraison | Zustellung fehlgeschlagen | Ошибка доставки | Falha na entrega |
| 退出登录 | Sign out | ログアウト | Cerrar sesión | Se déconnecter | Abmelden | Выйти | Sair |
| 未跟踪 | Untracked | 未追跡 | Sin seguimiento | Non suivi | Nicht verfolgt | Не отслеживается | Não rastreado |
| 未能显示 | Not shown | 未表示 | No se pudo mostrar | Non affiché | Nicht angezeigt | Не показано | Não exibido |
| 未提供退出码 | No exit code provided | 終了コードがありません | Sin código de salida | Aucun code de sortie fourni | Kein Exit-Code angegeben | Код выхода не указан | Nenhum código de saída fornecido |
| 未完成 | Incomplete | 未完了 | Incompleto | Incomplet | Unvollständig | Не завершено | Incompleto |
| 文件预览 | File preview | ファイルプレビュー | Vista previa del archivo | Aperçu du fichier | Dateivorschau | Предпросмотр файла | Prévia do arquivo |
| 无法保存显示设置，请检查当前设备的存储权限。 | Couldn't save display settings. Check storage permissions on this device. | 表示設定を保存できませんでした。このデバイスのストレージ権限を確認してください。 | No se pudo guardar la configuración de visualización. Comprueba los permisos de almacenamiento de este dispositivo. | Impossible d’enregistrer les paramètres d’affichage. Vérifiez les autorisations de stockage de cet appareil. | Die Anzeigeeinstellungen konnten nicht gespeichert werden. Prüfe die Speicherberechtigungen auf diesem Gerät. | Не удалось сохранить настройки отображения. Проверьте разрешения на доступ к хранилищу на этом устройстве. | Não foi possível salvar as configurações de exibição. Verifique as permissões de armazenamento deste dispositivo. |
| 无法读取头像生成提示词。 | Couldn't read the avatar generation prompt. | アバター生成用のプロンプトを読み取れませんでした。 | No se pudo leer el prompt de generación del avatar. | Impossible de lire le prompt de génération de l’avatar. | Der Prompt zur Avatar-Erstellung konnte nicht gelesen werden. | Не удалось прочитать запрос для генерации аватара. | Não foi possível ler o prompt de geração do avatar. |
| 无输出 | No output | 出力なし | Sin salida | Aucune sortie | Keine Ausgabe | Нет вывода | Nenhuma saída |
| 无需授权 | No authorization needed | 承認不要 | No requiere autorización | Aucune autorisation requise | Keine Autorisierung erforderlich | Авторизация не требуется | Não requer autorização |
| 系统未能显示通知 | The system couldn't display the notification | システムが通知を表示できませんでした | El sistema no pudo mostrar la notificación | Le système n’a pas pu afficher la notification | Das System konnte die Benachrichtigung nicht anzeigen | Системе не удалось показать уведомление | O sistema não conseguiu exibir a notificação |
| 新建 Worktree | New Worktree | Worktree を新規作成 | Nuevo Worktree | Nouveau Worktree | Neuer Worktree | Новый Worktree | Novo Worktree |
| 新建伙伴 | New partner | パートナーを新規作成 | Nuevo compañero | Nouveau partenaire | Neuer Partner | Новый партнёр | Novo parceiro |
| 修改名称 | Rename | 名前を変更 | Cambiar nombre | Renommer | Umbenennen | Переименовать | Renomear |
| 需手动配置 | Manual setup required | 手動設定が必要 | Requiere configuración manual | Configuration manuelle requise | Manuelle Einrichtung erforderlich | Требуется настройка вручную | Configuração manual necessária |
| 需要登录 | Sign-in required | ログインが必要 | Requiere iniciar sesión | Connexion requise | Anmeldung erforderlich | Требуется вход | Login necessário |
| 需要回应 | Needs reply | 応答が必要 | Necesita respuesta | Réponse requise | Antwort erforderlich | Требуется ответ | Requer resposta |
| 研发协作接入 | Dev collaboration integrations | 開発コラボレーション連携 | Integraciones de colaboración de desarrollo | Intégrations de collaboration dev | Integrationen für die Entwicklungszusammenarbeit | Интеграции для разработки | Integrações de colaboração para desenvolvimento |
| 验证码 | Verification code | 認証コード | Código de verificación | Code de vérification | Bestätigungscode | Код подтверждения | Código de verificação |
| 移除中… | Removing… | 削除中… | Quitando… | Retrait… | Wird entfernt… | Удаление… | Removendo… |
| 已断开 | Disconnected | 切断済み | Desconectado | Déconnecté | Getrennt | Нет соединения | Desconectado |
| 已关闭 | Closed | クローズ済み | Cerrado | Fermé | Geschlossen | Отключено | Fechado |
| 已合入 · 待同步 | Merged · awaiting sync | マージ済み · 同期待ち | Fusionado · pendiente de sincronización | Fusionné · à synchroniser | Zusammengeführt · Synchronisierung ausstehend | Объединено · ожидает синхронизации | Mesclado · aguardando sincronização |
| 已结束 | Ended | 終了済み | Finalizado | Terminé | Beendet | Завершено | Encerrado |
| 已连接 | Connected | 接続済み | Conectado | Connecté | Verbunden | Подключено | Conectado |
| 已暂停 | Paused | 一時停止中 | En pausa | En pause | Pausiert | Приостановлено | Pausado |
| 已执行 | Executed | 実行済み | Ejecutado | Exécuté | Ausgeführt | Выполнено | Executado |
| 已中断 | Interrupted | 中断済み | Interrumpido | Interrompu | Unterbrochen | Прервано | Interrompido |
| 用户改过内容但决定不发 | User edited the content but decided not to send it | ユーザーが内容を編集しましたが、送信しないことにしました | El usuario editó el contenido pero decidió no enviarlo | L’utilisateur a modifié le contenu mais a décidé de ne pas l’envoyer | Benutzer hat den Inhalt bearbeitet, aber entschieden, ihn nicht zu senden | Пользователь изменил текст, но решил не отправлять его | O usuário editou o conteúdo, mas decidiu não enviar |
| 邮箱 | Email | メールアドレス | Correo electrónico | E-mail | E-Mail | Эл. почта | E-mail |
| 邮箱验证码 | Email verification code | メールの認証コード | Código de verificación por correo electrónico | Code de vérification par e-mail | E-Mail-Bestätigungscode | Код подтверждения из письма | Código de verificação por e-mail |
| 游离 HEAD | Detached HEAD | デタッチされた HEAD | HEAD desasociado | HEAD détaché | Abgetrennter HEAD | Отсоединённый HEAD | HEAD desanexado |
| 有配套背景 | Has matching background | 対応する背景あり | Con fondo a juego | Avec fond assorti | Passender Hintergrund vorhanden | Есть подходящий фон | Tem fundo correspondente |
| 语气风格（告别“人机味”） | Tone and voice (no robotic feel) | 話し方のトーン（ロボットっぽさをなくす） | Tono y estilo (sin sonar robótico) | Ton et style (sans côté « robotique ») | Tonfall und Stil (ohne Roboterton) | Тон общения (без «роботизированного» звучания) | Tom e estilo (sem tom robótico) |
| 在 Kode 窗口管理 | Manage in the Kode window | Kode ウィンドウで管理 | Gestionar en la ventana de Kode | Gérer dans la fenêtre Kode | Im Kode-Fenster verwalten | Управлять в окне Kode | Gerenciar na janela do Kode |
| 暂存更改 | Stage changes | 変更をステージング | Preparar cambios | Indexer les modifications | Änderungen stagen | Добавить изменения в индекс | Preparar alterações |
| 暂时无法读取会话名称 | Couldn't read the session name right now | 現在セッション名を読み取れません | No se puede leer el nombre de la sesión en este momento | Impossible de lire le nom de la session pour l’instant | Der Sitzungsname kann gerade nicht gelesen werden | Пока не удаётся прочитать название сессии | Não foi possível ler o nome da sessão agora |
| 暂停 Goal | Pause Goal | Goal を一時停止 | Pausar Goal | Suspendre Goal | Goal pausieren | Приостановить Goal | Pausar Goal |
| 这个伙伴负责什么、按什么标准做事、什么时候问你 | What this partner does, the standards it follows, and when it asks you | このパートナーが担当すること、判断基準、いつあなたに確認するか | Qué hace este compañero, qué criterios sigue y cuándo te pregunta | Ce que fait ce partenaire, les critères qu’il suit et quand il vous sollicite | Wofür dieser Partner zuständig ist, nach welchen Standards er arbeitet und wann er dich fragt | Чем занимается этот партнёр, по каким правилам работает и когда обращается к вам | O que este parceiro faz, quais critérios segue e quando pergunta a você |
| 正在读取此 Agent 的模型 | Loading models for this Agent | この Agent のモデルを読み込み中 | Cargando los modelos de este Agent | Chargement des modèles de cet Agent | Modelle für diesen Agent werden geladen | Загрузка моделей этого Agent | Lendo os modelos deste Agent |
| 正在读取伙伴… | Loading partner… | パートナーを読み込み中… | Cargando compañero… | Chargement du partenaire… | Partner wird geladen… | Загрузка партнёра… | Lendo parceiro… |
| 正在读取模型… | Loading models… | モデルを読み込み中… | Cargando modelos… | Chargement des modèles… | Modelle werden geladen… | Загрузка моделей… | Lendo modelos… |
| 正在读取头像 | Loading avatar | アバターを読み込み中 | Cargando avatar | Chargement de l’avatar | Avatar wird geladen | Загрузка аватара | Lendo avatar |
| 正在发送… | Sending… | 送信中… | Enviando… | Envoi… | Wird gesendet… | Отправка… | Enviando… |
| 正在访问网页 | Fetching web page | Web ページを取得中 | Consultando la página web | Récupération de la page web | Webseite wird aufgerufen | Загрузка веб-страницы | Acessando página da web |
| 正在更新计划 | Updating plan | 計画を更新中 | Actualizando plan | Mise à jour du plan | Plan wird aktualisiert | Обновление плана | Atualizando plano |
| 正在连接… | Connecting… | 接続中… | Conectando… | Connexion… | Wird verbunden… | Подключение… | Conectando… |
| 正在投递 | Delivering | 配信中 | Entregando | Livraison en cours | Wird zugestellt | Доставка | Entregando |
| 正在修改 | Editing | 編集中 | Editando | Modification en cours | Wird bearbeitet | Изменение | Editando |
| 正在执行 | Executing | 実行中 | Ejecutando | Exécution en cours | Wird ausgeführt | Выполнение | Executando |
| 执行未完成 | Execution incomplete | 実行未完了 | Ejecución incompleta | Exécution incomplète | Ausführung unvollständig | Выполнение не завершено | Execução incompleta |
| 只提 MR | MR only | MR のみ | Solo MR | MR uniquement | Nur MR | Только MR | Apenas MR |
| 只提 MR 不合入 | MR only, no merge | MR のみ作成（マージなし） | Solo MR, sin fusión | MR uniquement, sans fusion | Nur MR, kein Merge | Только MR, без слияния | Apenas MR, sem mesclar |
| 重试读取 | Retry read | 読み込みを再試行 | Reintentar lectura | Réessayer la lecture | Erneut lesen | Повторить чтение | Tentar ler novamente |
| 重新读取模型 | Reload models | モデルを再読み込み | Recargar modelos | Recharger les modèles | Modelle neu laden | Повторно загрузить модели | Reler modelos |
| 主机 | Host | ホスト | Host | Hôte | Host | Хост | Host |
| 主目录暂未满足快进同步条件。 | The primary directory isn't ready for fast-forward sync. | メインディレクトリは現在、fast-forward 同期の条件を満たしていません。 | El directorio principal aún no cumple las condiciones para la sincronización de avance rápido. | Le répertoire principal ne remplit pas encore les conditions d’une synchronisation en avance rapide. | Das Hauptverzeichnis erfüllt die Voraussetzungen für eine Fast-Forward-Synchronisierung noch nicht. | Основной каталог пока не готов к синхронизации с перемоткой вперёд. | O diretório principal ainda não atende às condições de sincronização por fast-forward. |
| 状态 | Status | 状態 | Estado | État | Status | Состояние | Estado |
| 状态通知 | Status notification | 状態通知 | Notificación de estado | Notification d’état | Statusbenachrichtigung | Уведомление о состоянии | Notificação de estado |
| 子目录 | Subdirectory | サブディレクトリ | Subdirectorio | Sous-répertoire | Unterverzeichnis | Подкаталог | Subdiretório |
| 最近完成 | Recently completed | 最近完了 | Completados recientemente | Récemment terminés | Kürzlich abgeschlossen | Недавно завершённые | Concluídos recentemente |
| Agent 命令 | Agent commands | Agent コマンド | Comandos de Agent | Commandes Agent | Agent-Befehle | Команды Agent | Comandos do Agent |
| DeepSeek Harness 账号 | DeepSeek Harness account | DeepSeek Harness アカウント | Cuenta de DeepSeek Harness | Compte DeepSeek Harness | DeepSeek Harness-Konto | Аккаунт DeepSeek Harness | Conta DeepSeek Harness |
| Git 仓库 | Git repository | Git リポジトリ | Repositorio Git | Dépôt Git | Git-Repository | Репозиторий Git | Repositório Git |
| PalmX 扫码 | PalmX QR code | PalmX で QR スキャン | Escanear QR de PalmX | Code QR PalmX | PalmX QR-Code | QR-код PalmX | QR code do PalmX |
|  · 伙伴设置 |  · partner settings |  · パートナー設定 |  · configuración del compañero |  · configuration du partenaire |  · Partnerkonfiguration |  · настройки партнёра |  · configurações do parceiro |
|  · 批准后全额返还，6 小时恢复至上限 |  · Fully refunded after approval, back to the limit in 6 hours |  · 承認後に全額戻り、6 時間で上限まで回復 |  · Reembolso completo tras la aprobación; el límite se recupera en 6 horas |  · remboursé intégralement après approbation, plafond rétabli en 6 heures |  · Nach der Genehmigung vollständig erstattet, in 6 Stunden wieder am Limit |  · Полный возврат после одобрения, лимит восстановится через 6 часов |  · Reembolso integral após aprovação, de volta ao limite em 6 horas |
|  详情 |  details |  詳細 |  detalles |  détails |  Details |  подробности |  detalhes |
| 。用自然语言描述格式与示例；与默认相同即使用默认。 | . Describe the format and examples in natural language; if it matches the default, the default is used. | 。形式と例を自然言語で記述してください。デフォルトと同じ場合はデフォルトを使用します。 | . Describe el formato y los ejemplos en lenguaje natural; si coincide con el valor predeterminado, se usa el predeterminado. | . Décrivez le format et les exemples en langage naturel ; si c’est identique au texte par défaut, la valeur par défaut est utilisée. | . Format und Beispiele in natürlicher Sprache beschreiben; entspricht die Angabe dem Standard, wird der Standard verwendet. | . Опишите формат и примеры обычным языком; если они совпадают с вариантом по умолчанию, используется он. | . Descreva o formato e os exemplos em linguagem natural; se for igual ao padrão, o padrão será usado. |
| ‹ 伙伴 | ‹ Partner | ‹ パートナー | ‹ Compañero | ‹ Partenaire | ‹ Partner | ‹ Партнёр | ‹ Parceiro |
| （每行填写一项） | (one per line) | （1 行につき 1 項目） | (uno por línea) | (un élément par ligne) | (ein Eintrag pro Zeile) | (по одному в строке) | (um por linha) |
| （默认） | (default) | （デフォルト） | (predeterminado) | (par défaut) | (Standard) | (по умолчанию) | (padrão) |
| (无提交说明) | (No commit message) | (コミットメッセージなし) | (Sin mensaje de commit) | (aucun message de commit) | (Keine Commit-Nachricht) | (без описания коммита) | (Sem mensagem de commit) |
| 「别急，这块逻辑确实绕，我先把关键路径顺了一遍，咱们一步步来看。」 | "Take it easy, this logic is genuinely tricky. I traced the critical path first, so let's go step by step." | 「焦らないでください。このロジックは確かに入り組んでいますが、先に主要な流れを一通り整理したので、一緒に順を追って見ていきましょう。」 | «Tranquilo, esta lógica es realmente enrevesada. Primero he repasado la ruta crítica, así que vamos paso a paso.» | « Ne t’inquiète pas, cette logique est vraiment tordue. J’ai d’abord parcouru le chemin critique, on va avancer étape par étape. » | „Keine Eile, diese Logik ist wirklich verzwickt. Ich habe zuerst den kritischen Pfad nachverfolgt, gehen wir es Schritt für Schritt durch.“ | «Не спеши, логика тут и правда запутанная. Я сначала прошёлся по ключевому пути, так что разберёмся шаг за шагом.» | “Calma, essa lógica é realmente enrolada. Primeiro percorri o caminho crítico, então vamos olhar passo a passo.” |
| 「刚帮你扫了一眼，这处有个小坑，我先记在看板上了，你看现在顺手处理还是晚点？」 | "I took a quick look for you and found a small snag here. I've put it on the Board for now — want to handle it now or later?" | 「ちょっと確認してみたら、ここに小さな落とし穴がありました。ひとまずボードに記録しておきましたが、今すぐ対応しますか、それとも後回しにしますか？」 | «Le he echado un vistazo rápido por ti y hay un pequeño escollo aquí. Lo he anotado en el Tablero de momento: ¿prefieres resolverlo ahora o más tarde?» | « Je viens de jeter un œil pour toi, il y a un petit piège ici. Je l’ai noté sur le tableau pour l’instant : tu préfères t’en occuper maintenant ou plus tard ? » | „Ich habe kurz für dich drübergeschaut und hier eine kleine Stolperstelle gefunden. Ich habe sie erst mal aufs Kanban-Board gesetzt – willst du sie jetzt gleich angehen oder lieber später?“ | «Быстро глянул за тебя: тут есть небольшая загвоздка. Я уже занёс её на доску — разберёмся сейчас или позже?» | “Dei uma olhada rápida para você e encontrei uma pequena armadilha aqui. Já anotei no Quadro — prefere resolver agora ou deixar para depois?” |
| 「两个阻断项：第 42 行空指针、回调缺超时。建议先修前者，要我顺手提 patch 吗？」 | "Two blockers: a null pointer on line 42 and a callback with no timeout. I'd fix the first one first — want me to throw together a patch while I'm at it?" | 「ブロッカーが 2 つ：42 行目の null ポインタ、コールバックにタイムアウトなし。まず前者を直すのがおすすめですが、ついでに patch を出しておきましょうか？」 | «Dos problemas bloqueantes: un puntero nulo en la línea 42 y un callback sin timeout. Te recomiendo corregir el primero antes: ¿quieres que prepare un patch de paso?» | « Deux points bloquants : un pointeur nul à la ligne 42 et un callback sans timeout. Je te conseille de corriger le premier d’abord, tu veux que je prépare un patch au passage ? » | „Zwei Blocker: ein Nullpointer in Zeile 42 und ein Callback ohne Timeout. Ich würde zuerst Ersteres beheben – soll ich nebenbei schnell einen Patch zusammenwerfen?“ | «Два блокера: нулевой указатель на строке 42 и колбэк без таймаута. Сначала советую исправить первое — заодно набросать patch?» | “Dois bloqueios: ponteiro nulo na linha 42 e callback sem timeout. Sugiro corrigir o primeiro antes — quer que eu já prepare um patch?” |
| 「线上又在整活了？别慌，我把日志翻出来了，罪魁祸首八成是这个超时配置。」 | "Production acting up again? Don't worry, I pulled up the logs, and the timeout config is almost certainly the culprit." | 「本番環境がまた一騒ぎ起こしてます？慌てないで、ログを引っ張り出しました。犯人はまず間違いなくこのタイムアウト設定です。」 | «¿Otra vez líos en producción? Tranquilo, he sacado los registros y casi seguro que el culpable es esta configuración de timeout.» | « La prod fait encore des siennes ? Pas de panique, j’ai sorti les logs, et le coupable est très probablement cette config de timeout. » | „Die Produktion macht wieder Ärger? Keine Sorge, ich habe die Logs rausgesucht, und der Übeltäter ist mit ziemlicher Sicherheit diese Timeout-Konfiguration.“ | «На проде опять всё кувырком? Не волнуйся, я поднял логи: почти наверняка виновата настройка таймаута.» | “Produção aprontando de novo? Fique tranquilo, puxei os logs e o culpado quase certo é essa configuração de timeout.” |
| 「这两件事我先替你盯住，周四前没动静我再提醒你；眼下只需要你拍板接口方案。」 | "I'll keep an eye on both of these for you and nudge you if nothing moves by Thursday. For now, all I need from you is a call on the API approach." | 「この 2 件は私が見ておきます。木曜までに動きがなければ改めてお知らせします。今必要なのは API 方針のご判断だけです。」 | «Me encargo de vigilar estos dos temas por ti y te aviso si no hay novedades antes del jueves. Por ahora solo necesito que decidas el enfoque de la API.» | « Je garde un œil sur ces deux points pour toi et te relancerai si rien ne bouge d’ici jeudi. Pour l’instant, j’ai juste besoin de ton feu vert sur l’approche de l’API. » | „Die beiden Punkte behalte ich für dich im Blick, und wenn sich bis Donnerstag nichts tut, erinnere ich dich noch mal. Von dir brauche ich aktuell nur eine Entscheidung zum API-Ansatz.“ | «За этими двумя вещами я послежу за тебя и напомню, если до четверга ничего не сдвинется; сейчас от тебя нужно только утвердить схему API.» | “Fico de olho nesses dois assuntos por você e te aviso se nada andar até quinta. Por enquanto, só preciso que você decida a abordagem da API.” |
| /绝对路径 | /absolute/path | /絶対パス | /ruta/absoluta | /chemin/absolu | /absoluter/Pfad | /абсолютный/путь | /caminho/absoluto |
| 14 天 | 14 days | 14 日間 | 14 días | 14 jours | 14 Tage | 14 дней | 14 dias |
| 24 小时 | 24 hours | 24 時間 | 24 horas | 24 heures | 24 Stunden | 24 часа | 24 horas |
| 3 天 | 3 days | 3 日間 | 3 días | 3 jours | 3 Tage | 3 дня | 3 dias |
| 6 位验证码 | 6-digit verification code | 6 桁の認証コード | Código de verificación de 6 dígitos | Code de vérification à 6 chiffres | 6-stelliger Bestätigungscode | 6-значный код подтверждения | Código de verificação de 6 dígitos |
| 7 天 | 7 days | 7 日間 | 7 días | 7 jours | 7 Tage | 7 дней | 7 dias |
| 安装 CLI | Install CLI | CLI をインストール | Instalar CLI | Installer le CLI | CLI installieren | Установить CLI | Instalar CLI |
| 安装命令已结束，但没有找到 CLI；请检查目标主机的安装路径。 | The install command finished, but no CLI was found. Check the installation path on the target host. | インストールコマンドは終了しましたが、CLI が見つかりませんでした。対象ホストのインストール先を確認してください。 | El comando de instalación ha finalizado, pero no se encontró ningún CLI. Comprueba la ruta de instalación en el host de destino. | La commande d’installation est terminée, mais aucun CLI n’a été trouvé. Vérifiez le chemin d’installation sur l’hôte cible. | Der Installationsbefehl ist beendet, aber es wurde keine CLI gefunden. Prüfe den Installationspfad auf dem Ziel-Host. | Команда установки завершилась, но CLI не найден. Проверьте путь установки на целевом хосте. | O comando de instalação terminou, mas nenhuma CLI foi encontrada. Verifique o caminho de instalação no Host de destino. |
| 安装依赖 | Install dependencies | 依存関係をインストール | Instalar dependencias | Installer les dépendances | Abhängigkeiten installieren | Установить зависимости | Instalar dependências |
| 安装中… | Installing… | インストール中… | Instalando… | Installation… | Wird installiert… | Установка… | Instalando… |
| 按伙伴筛选看板 | Filter board by partner | パートナーでボードを絞り込む | Filtrar tablero por compañero | Filtrer le tableau par partenaire | Kanban-Board nach Partner filtern | Фильтр доски по партнёру | Filtrar Quadro por parceiro |
| 按间隔轮询已关注会话的新消息并发布 wecom/message 事件唤醒伙伴。 | Poll watched sessions for new messages at an interval and publish wecom/message events to wake the partner. | 一定間隔でウォッチ中のセッションの新着メッセージをポーリングし、wecom/message イベントを発行してパートナーを起動します。 | Consulta periódicamente los mensajes nuevos de las sesiones seguidas y publica eventos wecom/message para despertar al compañero. | Interroger à intervalle régulier les nouveaux messages des sessions suivies et publier des événements wecom/message pour réveiller le partenaire. | Überwachte Sitzungen in Intervallen auf neue Nachrichten abfragen und wecom/message-Events veröffentlichen, um den Partner zu wecken. | Периодически опрашивать отслеживаемые сессии на новые сообщения и публиковать события wecom/message, чтобы разбудить партнёра. | Consultar em intervalos as novas mensagens das sessões acompanhadas e publicar eventos wecom/message para despertar o parceiro. |
| 按你的自定义口吻说明执行（例如称呼方式、长短偏好、口头禅或禁忌）。 | Follow your custom tone instructions (e.g. how to address you, length preferences, catchphrases, or things to avoid). | カスタムの話し方の指示に従って実行します（呼び方、長さの好み、口癖、避けたい表現など）。 | Sigue tus instrucciones de tono personalizadas al ejecutar (p. ej., cómo dirigirse a ti, preferencias de extensión, muletillas o temas a evitar). | Appliquer vos consignes de ton personnalisées (par exemple la façon de vous appeler, la longueur souhaitée, vos expressions favorites ou les sujets à éviter). | Anweisungen in deinem benutzerdefinierten Tonfall befolgen (z. B. Anrede, gewünschte Länge, Lieblingswendungen oder Tabus). | Следовать вашим настройкам тона общения (например, как к вам обращаться, предпочтительная длина, любимые обороты или запрещённые темы). | Seguir suas instruções personalizadas de tom (por exemplo, como chamar você, preferência de tamanho, expressões típicas ou o que evitar). |
| 按时间（定时） | Scheduled time | 時間指定（スケジュール） | Por hora (programada) | Heure planifiée | Nach Zeitplan | По времени (по расписанию) | Por horário (agendado) |
| 按项目集中管理并行分支工作树、关联会话与主目录同步状态。 | Manage parallel branch Worktrees, linked sessions, and primary directory sync status by project. | プロジェクト単位で並行ブランチの Worktree、関連セッション、メインディレクトリの同期状態をまとめて管理します。 | Gestiona por proyecto los Worktrees de ramas paralelas, las sesiones vinculadas y el estado de sincronización del directorio principal. | Gérer de façon centralisée par projet les Worktree des branches parallèles, les sessions associées et l’état de synchronisation du répertoire principal. | Parallele Branch-Worktrees, verknüpfte Sitzungen und den Synchronisierungsstatus des Hauptverzeichnisses projektweise verwalten. | Управлять Worktree параллельных ветвей, связанными сессиями и состоянием синхронизации основного каталога по проектам. | Gerenciar por projeto os Worktrees de branches paralelas, as sessões vinculadas e o estado de sincronização do diretório principal. |
| 按作用域筛选 | Filter by scope | スコープで絞り込む | Filtrar por ámbito | Filtrer par portée | Nach Scope filtern | Фильтровать по области | Filtrar por escopo |
| 版本 | Version | バージョン | Versión | Version | Version | Версия | Versão |
| 版本  | Version  | バージョン  | Versión  | Version  | Version  | Версия  | Versão  |
| 版本未知 | Unknown version | バージョン不明 | Versión desconocida | Version inconnue | Version unbekannt | Версия неизвестна | Versão desconhecida |
| 办公 | Office | オフィス | Oficina | Bureau | Büro | Офис | Escritório |
| 绑定 TAPD 项目查询和流转需求/缺陷，或通过专属 Webhook 自动响应工单变更 | Link TAPD projects to query and move stories/bugs, or auto-respond to ticket changes with a dedicated Webhook | TAPD プロジェクトを連携して要件/不具合の照会やステータス変更を行ったり、専用 Webhook でチケットの変更に自動対応したりできます | Vincula proyectos de TAPD para consultar y mover historias/defectos, o responde automáticamente a cambios de tickets con un Webhook exclusivo | Associer des projets TAPD pour consulter et faire avancer les besoins/anomalies, ou répondre automatiquement aux changements de tickets via un Webhook dédié. | TAPD-Projekte verknüpfen, um Anforderungen/Fehler abzufragen und im Workflow weiterzubewegen, oder über einen eigenen Webhook automatisch auf Ticket-Änderungen reagieren | Привязывать проекты TAPD для поиска и перевода требований/дефектов или автоматически реагировать на изменения тикетов через отдельный Webhook | Vincular projetos TAPD para consultar e movimentar requisitos/defeitos ou responder automaticamente a mudanças de chamados com um Webhook dedicado |
| 保持唤醒 | Keep awake | スリープを防止 | Mantener despierto | Garder éveillé | Wach halten | Не засыпает | Manter acordado |
| 保存并连接 | Save and connect | 保存して接続 | Guardar y conectar | Enregistrer et connecter | Speichern und verbinden | Сохранить и подключить | Salvar e conectar |
| 保存并批准 | Save and approve | 保存して承認 | Guardar y aprobar | Enregistrer et approuver | Speichern und genehmigen | Сохранить и одобрить | Salvar e aprovar |
| 保存并验证 | Save and verify | 保存して検証 | Guardar y verificar | Enregistrer et vérifier | Speichern und prüfen | Сохранить и проверить | Salvar e verificar |
| 保存规则 | Save rule | ルールを保存 | Guardar regla | Enregistrer la règle | Regel speichern | Сохранить правило | Salvar regra |
| 保存后，伙伴会在原对话里使用所选 Agent 和模型继续。 | After saving, the partner will continue in the original conversation with the selected Agent and model. | 保存すると、パートナーは元の会話で選択した Agent とモデルを使って続行します。 | Tras guardar, el compañero continuará en la conversación original con el Agent y el modelo seleccionados. | Après l’enregistrement, le partenaire poursuivra dans la conversation d’origine avec l’Agent et le modèle sélectionnés. | Nach dem Speichern macht der Partner im ursprünglichen Gespräch mit dem gewählten Agent und Modell weiter. | После сохранения партнёр продолжит исходный диалог с выбранными Agent и моделью. | Após salvar, o parceiro continuará na conversa original com o Agent e o modelo selecionados. |
| 保存后会生成专属本机 Webhook 地址，可从 Slack Event Subscriptions / Outgoing Webhook 或中转脚本推送过来。 | After saving, a dedicated local Webhook URL is generated. You can push to it from Slack Event Subscriptions / Outgoing Webhook or a relay script. | 保存すると専用のローカル Webhook URL が生成されます。Slack Event Subscriptions / Outgoing Webhook や中継スクリプトから送信できます。 | Tras guardar se genera una URL de Webhook local exclusiva. Puedes enviarle datos desde Slack Event Subscriptions / Outgoing Webhook o un script de reenvío. | Après l’enregistrement, une URL Webhook locale dédiée est générée. Vous pouvez y envoyer des événements depuis Slack Event Subscriptions / Outgoing Webhook ou un script relais. | Nach dem Speichern wird eine eigene lokale Webhook-Adresse erzeugt. Dorthin kann aus Slack Event Subscriptions / Outgoing Webhook oder über ein Relay-Skript gesendet werden. | После сохранения будет создан отдельный локальный адрес Webhook, на который можно отправлять данные из Slack Event Subscriptions / Outgoing Webhook или через скрипт-ретранслятор. | Após salvar, um endereço de Webhook local dedicado será gerado. Você pode enviar para ele a partir do Slack Event Subscriptions / Outgoing Webhook ou de um script de retransmissão. |
| 保存后生成专属 Webhook 地址，配置到 Linear Webhook 即可在 Issue 贴标、指派或 @ 提及时自动唤醒伙伴。 | After saving, a dedicated Webhook URL is generated. Add it to Linear Webhook to automatically wake the partner when an Issue is labeled, assigned, or @mentioned. | 保存すると専用の Webhook URL が生成されます。Linear Webhook に設定すると、Issue へのラベル付与、アサイン、@ メンション時にパートナーを自動で起動できます。 | Tras guardar se genera una URL de Webhook exclusiva. Añádela a Linear Webhook para despertar automáticamente al compañero cuando se etiquete, asigne o mencione (@) una Issue. | Après l’enregistrement, une URL Webhook dédiée est générée. Configurez-la dans Linear Webhook pour réveiller automatiquement le partenaire lorsqu’un Issue reçoit une étiquette, est assigné ou est mentionné avec @. | Nach dem Speichern wird eine eigene Webhook-Adresse erzeugt. Hinterlege sie in Linear Webhook, damit der Partner automatisch geweckt wird, wenn ein Issue ein Label erhält, zugewiesen oder mit @ erwähnt wird. | После сохранения будет создан отдельный адрес Webhook. Укажите его в Linear Webhook, чтобы партнёр автоматически просыпался при добавлении метки к Issue, назначении или @упоминании. | Após salvar, um endereço de Webhook dedicado será gerado. Configure-o no Linear Webhook para despertar o parceiro automaticamente quando uma Issue receber uma etiqueta, for atribuída ou mencionar @. |
| 保存后生成专属 Webhook 入口，可直接对接 Discord Bot / 中转脚本触发伙伴。 | After saving, a dedicated Webhook endpoint is generated. You can use it directly with a Discord Bot / relay script to trigger the partner. | 保存すると専用の Webhook エンドポイントが生成され、Discord Bot / 中継スクリプトから直接パートナーを起動できます。 | Tras guardar se genera un endpoint de Webhook exclusivo. Puedes conectarlo directamente a un Discord Bot / script de reenvío para activar al compañero. | Après l’enregistrement, un point d’entrée Webhook dédié est généré. Il peut être relié directement à un Discord Bot / script relais pour déclencher le partenaire. | Nach dem Speichern wird ein eigener Webhook-Endpunkt erzeugt, über den ein Discord Bot / Relay-Skript den Partner direkt auslösen kann. | После сохранения будет создана отдельная точка входа Webhook: её можно напрямую использовать с Discord Bot / скриптом-ретранслятором для запуска партнёра. | Após salvar, um endpoint de Webhook dedicado será gerado. Você pode conectá-lo diretamente a um Discord Bot / script de retransmissão para disparar o parceiro. |
| 保存连接 | Save connection | 接続を保存 | Guardar conexión | Enregistrer la connexion | Verbindung speichern | Сохранить подключение | Salvar conexão |
| 保存连接器 | Save connector | コネクタを保存 | Guardar conector | Enregistrer le connecteur | Konnektor speichern | Сохранить коннектор | Salvar conector |
| 保存目标 | Save goal | 目標を保存 | Guardar objetivo | Enregistrer l’objectif | Ziel speichern | Сохранить цель | Salvar objetivo |
| 保存配置 | Save settings | 設定を保存 | Guardar configuración | Enregistrer la configuration | Einstellungen speichern | Сохранить настройки | Salvar configurações |
| 保存时间未知 | Unknown save time | 保存日時不明 | Hora de guardado desconocida | Heure d’enregistrement inconnue | Speicherzeit unbekannt | Время сохранения неизвестно | Momento do salvamento desconhecido |
| 保存修改 | Save changes | 変更を保存 | Guardar cambios | Enregistrer les modifications | Änderungen speichern | Сохранить изменения | Salvar alterações |
| 保存主机 | Save host | ホストを保存 | Guardar host | Enregistrer l’hôte | Host speichern | Сохранить хост | Salvar Host |
| 备注（可选） | Note (optional) | メモ（任意） | Nota (opcional) | Note (facultative) | Notiz (optional) | Примечание (необязательно) | Observação (opcional) |
| 备注名（可选） | Nickname (optional) | ニックネーム（任意） | Alias (opcional) | Surnom (facultatif) | Spitzname (optional) | Псевдоним (необязательно) | Apelido (opcional) |
| 背景视频无法播放，请使用 H.264 编码的 MP4。 | The background video can't play. Please use an H.264-encoded MP4. | 背景動画を再生できません。H.264 でエンコードされた MP4 を使用してください。 | No se puede reproducir el vídeo de fondo. Usa un MP4 codificado en H.264. | La vidéo de fond ne peut pas être lue. Utilisez un MP4 encodé en H.264. | Das Hintergrundvideo kann nicht abgespielt werden. Bitte eine H.264-kodierte MP4-Datei verwenden. | Фоновое видео не воспроизводится. Используйте MP4 в кодировке H.264. | O vídeo de fundo não pode ser reproduzido. Use um MP4 codificado em H.264. |
| 背景显示模式 | Background display mode | 背景表示モード | Modo de visualización del fondo | Mode d’affichage du fond | Hintergrund-Anzeigemodus | Режим отображения фона | Modo de exibição do fundo |
| 被其它工具锁定 | Locked by another tool | 他のツールにロックされています | Bloqueado por otra herramienta | Verrouillé par un autre outil | Von einem anderen Tool gesperrt | Заблокировано другим инструментом | Bloqueado por outra ferramenta |
| 本地目录已被删除，可安全清理 Git 记录 | The local directory has been deleted; its Git record is safe to clean up. | ローカルディレクトリは削除済みです。Git の記録は安全にクリーンアップできます | El directorio local se ha eliminado; puedes limpiar su registro de Git sin riesgo. | Le répertoire local a été supprimé ; son enregistrement Git peut être nettoyé sans risque. | Das lokale Verzeichnis wurde gelöscht; der Git-Eintrag kann sicher bereinigt werden. | Локальный каталог удалён — запись Git можно безопасно очистить. | O diretório local foi excluído; o registro do Git pode ser limpo com segurança |
| 本机 Webhook：就绪 | Local Webhook: ready | ローカル Webhook：準備完了 | Webhook local: listo | Webhook local : prêt | Lokaler Webhook: bereit | Локальный Webhook: готов | Webhook local: pronto |
| 本机配置 | Local config | ローカル設定 | Configuración local | Configuration locale | Lokale Konfiguration | Локальная конфигурация | Configuração local |
| 本机尚未检测到全局 TAPD 配置，直接在这里填写一次个人访问令牌（Token）即可打通全机 TAPD（仅保存在本机 0600 私有文件）。 | No global TAPD config found on this computer. Enter a personal access Token here once to enable TAPD machine-wide (saved only in a local 0600 private file). | このコンピューターではグローバルな TAPD 設定が検出されていません。ここに個人用アクセストークン（Token）を 1 回入力すれば、コンピューター全体で TAPD を利用できます（ローカルの 0600 権限の非公開ファイルにのみ保存されます）。 | No se ha detectado una configuración global de TAPD en este equipo. Introduce aquí una vez un Token de acceso personal para habilitar TAPD en todo el equipo (se guarda solo en un archivo privado local con permisos 0600). | Aucune configuration TAPD globale n’a été détectée sur cet ordinateur. Saisissez ici une fois votre jeton d’accès personnel (Token) pour activer TAPD sur toute la machine (enregistré uniquement dans un fichier privé local en 0600). | Auf diesem Computer wurde keine globale TAPD-Konfiguration gefunden. Trage hier einmal einen persönlichen Zugriffs-Token ein, um TAPD auf dem ganzen Rechner verfügbar zu machen (nur lokal in einer privaten 0600-Datei gespeichert). | На этом компьютере не найдена глобальная конфигурация TAPD. Достаточно один раз указать здесь персональный токен доступа (Token), чтобы TAPD заработал на всей машине (данные хранятся только в локальном приватном файле с правами 0600). | Nenhuma configuração global do TAPD foi detectada neste computador. Preencha aqui uma vez um Token de acesso pessoal para habilitar o TAPD em toda a máquina (salvo apenas em um arquivo privado local 0600). |
| 本轮已中断 | Turn interrupted | このターンは中断されました | Turno interrumpido | Tour interrompu | Durchlauf unterbrochen | Ход прерван | Turno interrompido |
| 本月 Token | This month's Token | 今月の Token | Token de este mes | Token de ce mois | Token dieses Monats | Token за этот месяц | Token deste mês |
| 编辑 DeepSeek Harness | Edit DeepSeek Harness | DeepSeek Harness を編集 | Editar DeepSeek Harness | Modifier DeepSeek Harness | DeepSeek Harness bearbeiten | Редактировать DeepSeek Harness | Editar DeepSeek Harness |
| 编辑 Goal | Edit Goal | Goal を編集 | Editar Goal | Modifier Goal | Goal bearbeiten | Редактировать Goal | Editar Goal |
| 编辑 SSH 主机 | Edit SSH host | SSH ホストを編集 | Editar host SSH | Modifier l’hôte SSH | SSH-Host bearbeiten | Редактировать SSH-хост | Editar Host SSH |
| 编辑规则 | Edit rules | ルールを編集 | Editar reglas | Modifier les règles | Regeln bearbeiten | Редактировать правила | Editar regras |
| 编辑目标： | Edit goal:  | 目標を編集： | Editar objetivo:  | Modifier l’objectif : | Ziel bearbeiten:  | Изменить цель:  | Editar objetivo: |
| 编辑中 | Editing | 編集中 | Editando | Modification en cours | Wird bearbeitet | Редактирование | Editando |
| 编辑自定义会话命名规则 | Edit custom session naming rules | カスタムのセッション命名ルールを編集 | Editar reglas de nomenclatura de sesiones personalizadas | Modifier les règles de nommage personnalisées des sessions | Benutzerdefinierte Regeln zur Sitzungsbenennung bearbeiten | Редактировать правила именования сессий | Editar regras personalizadas de nomenclatura de sessões |
| 变更 | Changes | 変更 | Cambios | Modifications | Änderungen | Изменения | Alterações |
| 变更树 | Change tree | 変更ツリー | Árbol de cambios | Arbre des modifications | Änderungsbaum | Дерево изменений | Árvore de alterações |
| 标签（英文逗号分隔） | Tags (comma-separated) | タグ（半角カンマ区切り） | Etiquetas (separadas por comas) | Étiquettes (séparées par des virgules) | Tags (durch englische Kommas getrennt) | Теги (через запятую) | Etiquetas (separadas por vírgula) |
| 标题 | Title | タイトル | Título | Titre | Titel | Заголовок | Título |
| 标为完成 | Mark as completed | 完了にする | Marcar como completado | Marquer comme terminé | Als abgeschlossen markieren | Отметить как выполненную | Marcar como concluído |
| 标准模式 | Standard mode | 標準モード | Modo estándar | Mode standard | Standardmodus | Стандартный режим | Modo padrão |
| 补充意见（可选） | Additional notes (optional) | 補足コメント（任意） | Comentarios adicionales (opcionales) | Commentaires supplémentaires (facultatifs) | Zusätzliche Anmerkungen (optional) | Дополнительный комментарий (необязательно) | Comentários adicionais (opcional) |
| 不固定项目（按任务动态查询） | No fixed project (query dynamically per task) | プロジェクトを固定しない（タスクごとに動的に検索） | Sin proyecto fijo (consulta dinámica por tarea) | Aucun projet fixe (requête dynamique par tâche) | Kein festes Projekt (dynamisch pro Aufgabe abfragen) | Без фиксированного проекта (динамический выбор по задаче) | Sem projeto fixo (consulta dinâmica por tarefa) |
| 不监听本地 Git（仅用 Webhook / gh） | Don't watch local Git (Webhook / gh only) | ローカル Git を監視しない（Webhook / gh のみ） | No supervisar Git local (solo Webhook / gh) | Ne pas surveiller le Git local (Webhook / gh uniquement) | Lokales Git nicht überwachen (nur Webhook / gh) | Не отслеживать локальный Git (только Webhook / gh) | Não monitorar o Git local (apenas Webhook / gh) |
| 不通知，只记在动态里 | Don't notify, log to activity only | 通知せず、アクティビティにのみ記録 | No notificar, solo registrar en la actividad | Pas de notification, simple ajout au fil d’activité | Keine Benachrichtigung, nur in den Aktivitäten festhalten | Не уведомлять, только добавить в ленту активности | Não notificar, registrar apenas na atividade |
| 不需要入库 | No need to store | 登録不要 | No es necesario almacenarlo | Inutile de l’enregistrer | Keine Speicherung nötig | Не требует сохранения | Não é necessário armazenar |
| 不指定默认项目（按会话自动识别） | No default project (auto-detect per session) | デフォルトプロジェクトを指定しない（セッションごとに自動判定） | Sin proyecto predeterminado (detección automática por sesión) | Aucun projet par défaut (détection automatique par session) | Kein Standardprojekt (automatisch pro Sitzung erkennen) | Без проекта по умолчанию (определяется автоматически по сессии) | Sem projeto padrão (detecção automática por sessão) |
| 部署并添加 | Deploy and add | デプロイして追加 | Desplegar y añadir | Déployer et ajouter | Bereitstellen und hinzufügen | Развернуть и добавить | Fazer deploy e adicionar |
| 部署或更新服务 | Deploy or update service | サービスをデプロイまたは更新 | Desplegar o actualizar el servicio | Déployer ou mettre à jour le service | Dienst bereitstellen oder aktualisieren | Развернуть или обновить сервис | Fazer deploy ou atualizar o serviço |
| 部署完成，正在检查接口… | Deployment complete, checking the API… | デプロイが完了しました。API を確認中… | Despliegue completado, comprobando la API… | Déploiement terminé, vérification de l’API… | Bereitstellung abgeschlossen, API wird geprüft… | Развёртывание завершено, проверка API… | Deploy concluído, verificando a API… |
| 部署完成步骤 | Deployment steps completed | 完了したデプロイステップ | Pasos de despliegue completados | Étapes de déploiement terminées | Abgeschlossene Bereitstellungsschritte | Этапы развёртывания завершены | Etapas de deploy concluídas |
| 部署站点并检查构建结果 | Deploy sites and check build results | サイトをデプロイし、ビルド結果を確認 | Desplegar sitios y comprobar los resultados de la compilación | Déployer les sites et vérifier les résultats du build | Sites bereitstellen und Buildergebnisse prüfen | Разворачивать сайты и проверять результаты сборки | Fazer deploy dos sites e verificar os resultados do build |
| 踩坑 | Pitfall | ハマりどころ | Escollo | Piège | Stolperstelle | Подводный камень | Armadilha |
| 参数或环境变量的 JSON 格式有误，请检查后重试。 | The JSON format of the parameters or environment variables is invalid. Check it and try again. | パラメータまたは環境変数の JSON 形式が正しくありません。確認してもう一度お試しください。 | El formato JSON de los parámetros o las variables de entorno no es válido. Revísalo e inténtalo de nuevo. | Le format JSON des paramètres ou des variables d’environnement est invalide. Vérifiez-le et réessayez. | Das JSON-Format der Parameter oder Umgebungsvariablen ist ungültig. Bitte prüfen und erneut versuchen. | Неверный формат JSON в параметрах или переменных окружения. Проверьте и повторите попытку. | O formato JSON dos parâmetros ou das variáveis de ambiente é inválido. Verifique e tente novamente. |
| 操作 | Actions | 操作 | Acciones | Actions | Aktionen | Действия | Ações |
| 操作审批 | Action approval | 操作の承認 | Aprobación de acciones | Approbation des actions | Aktionsfreigabe | Подтверждение действий | Aprovação de ações |
| 操作未完成，请重试或改用目标主机终端。 | The operation didn't finish. Try again or use the target host terminal. | 操作が完了しませんでした。再試行するか、対象ホストのターミナルをご利用ください。 | La operación no se completó. Inténtalo de nuevo o usa la terminal del host de destino. | L’opération ne s’est pas terminée. Réessayez ou utilisez le terminal de l’hôte cible. | Der Vorgang wurde nicht abgeschlossen. Versuche es erneut oder nutze das Terminal des Ziel-Hosts. | Операция не завершилась. Повторите попытку или используйте терминал целевого хоста. | A operação não foi concluída. Tente novamente ou use o terminal do Host de destino. |
| 操作已结束，请核对最新状态。 | The operation has finished. Check the latest status. | 操作は終了しました。最新の状態をご確認ください。 | La operación ha finalizado. Comprueba el estado más reciente. | L’opération est terminée. Vérifiez l’état le plus récent. | Der Vorgang ist beendet. Bitte prüfe den aktuellen Status. | Операция завершилась. Проверьте актуальное состояние. | A operação foi encerrada. Confira o estado mais recente. |
| 草稿 | Draft | 下書き | Borrador | Brouillon | Entwurf | Черновик | Rascunho |
| 侧边栏背景风格 | Sidebar background style | サイドバーの背景スタイル | Estilo del fondo de la barra lateral | Style du fond de la barre latérale | Hintergrundstil der Seitenleiste | Стиль фона боковой панели | Estilo do fundo da barra lateral |
| 测试 CLI 群发 | Test CLI broadcast | CLI 一斉送信をテスト | Probar difusión masiva por CLI | Tester la diffusion CLI | CLI-Broadcast testen | Тестовая рассылка CLI | Testar transmissão da CLI |
| 测试触发 | Test trigger | トリガーをテスト | Probar activación | Tester le déclencheur | Trigger testen | Проверить триггер | Testar disparo |
| 插件 | Plugins | プラグイン | Complementos | Plugins | Plugins | Плагины | Plugins |
| 插件开发模式 | Plugin development mode | プラグイン開発モード | Modo de desarrollo de complementos | Mode de développement de plugins | Plugin-Entwicklungsmodus | Режим разработки плагинов | Modo de desenvolvimento de plugins |
| 插件上下文 | Plugin context | プラグインコンテキスト | Contexto del complemento | Contexte du plugin | Plugin-Kontext | Контекст плагина | Contexto do plugin |
| 插件与集成 | Plugins & integrations | プラグインと連携 | Complementos e integraciones | Plugins et intégrations | Plugins & Integrationen | Плагины и интеграции | Plugins e integrações |
| 插件与技能来源 | Plugin and Skill sources | プラグインとスキルの提供元 | Orígenes de complementos y Skill | Sources de plugins et de Skill | Plugin- und Skill-Quellen | Источники плагинов и Skill | Fontes de plugins e de Skill |
| 查看 | View | 表示 | Ver | Voir | Ansehen | Просмотреть | Ver |
| 查看  | View  | 表示  | Ver  | Voir  | Ansehen  | Просмотр  | Ver  |
| 查看 Subagent | View Subagent | Subagent を表示 | Ver Subagent | Voir Subagent | Subagent ansehen | Просмотреть Subagent | Ver Subagent |
| 查看部署状态并读取构建与运行日志 | View deployment status and read build and runtime logs | デプロイ状態を表示し、ビルドログと実行ログを読み取る | Ver el estado del despliegue y leer los registros de compilación y ejecución | Consulter l’état du déploiement et lire les logs de build et d’exécution | Bereitstellungsstatus ansehen und Build- sowie Laufzeit-Logs lesen | Просматривать состояние развёртывания и читать логи сборки и выполнения | Ver o estado do deploy e ler os logs de build e de execução |
| 查看工作区 Git Graph、变更树、Diff 与暂存区 | View workspace Git Graph, change tree, Diff and staging area | ワークスペースの Git Graph、変更ツリー、Diff、ステージングエリアを表示 | Ver Git Graph, árbol de cambios, Diff y área de preparación del espacio de trabajo | Consulter le Git Graph de l’espace de travail, l’arbre des modifications, le Diff et l’index | Git Graph, Änderungsbaum, Diff und Staging-Bereich des Arbeitsbereichs ansehen | Просматривать Git Graph рабочего пространства, дерево изменений, Diff и область подготовленных изменений | Ver o Git Graph do espaço de trabalho, a árvore de alterações, o Diff e a área de preparação |
| 查看输入 | View input | 入力を表示 | Ver entrada | Voir l’entrée | Eingabe ansehen | Просмотреть ввод | Ver entrada |
| 查看原图 | View original image | 元画像を表示 | Ver imagen original | Voir l’image d’origine | Originalbild ansehen | Показать исходное изображение | Ver imagem original |
| 查询并编辑多维表格记录 | Query and edit table records | 多次元テーブルのレコードを検索して編集 | Consultar y editar registros de tablas multidimensionales | Consulter et modifier les enregistrements des tableaux multidimensionnels | Einträge in mehrdimensionalen Tabellen abfragen und bearbeiten | Запрашивать и редактировать записи многомерных таблиц | Consultar e editar registros de tabelas multidimensionais |
| 查询产品数据分析与 Feature Flags | Query product analytics and Feature Flags | プロダクト分析と Feature Flags を照会 | Consultar análisis de producto y Feature Flags | Consulter les analyses produit et les Feature Flags | Produktanalysen und Feature Flags abfragen | Запрашивать аналитику продукта и Feature Flags | Consultar análises de dados de produto e Feature Flags |
| 查询开源库的最新官方文档与示例 | Look up the latest official docs and examples for open source libraries | オープンソースライブラリの最新の公式ドキュメントとサンプルを検索 | Consultar la documentación oficial y los ejemplos más recientes de bibliotecas de código abierto | Consulter la documentation officielle et les exemples les plus récents des bibliothèques open source | Aktuelle offizielle Dokumentation und Beispiele für Open-Source-Bibliotheken nachschlagen | Искать актуальную официальную документацию и примеры для библиотек с открытым кодом | Consultar a documentação oficial e os exemplos mais recentes de bibliotecas open source |
| 查询数据库并管理 Supabase 项目 | Query databases and manage Supabase projects | データベースを照会し、Supabase プロジェクトを管理 | Consultar bases de datos y gestionar proyectos de Supabase | Interroger les bases de données et gérer les projets Supabase | Datenbanken abfragen und Supabase-Projekte verwalten | Выполнять запросы к базам данных и управлять проектами Supabase | Consultar bancos de dados e gerenciar projetos Supabase |
| 查询未完成 | Query incomplete | 照会未完了 | Consulta incompleta | Requête incomplète | Abfrage unvollständig | Запрос не завершён | Consulta incompleta |
| 查询支付订单、客户与订阅状态 | Query payment orders, customers and subscription status | 支払い注文・顧客・サブスクリプションの状態を照会 | Consultar pedidos de pago, clientes y estado de las suscripciones | Consulter les commandes de paiement, les clients et l’état des abonnements | Zahlungsaufträge, Kunden und Abo-Status abfragen | Запрашивать платёжные заказы, клиентов и состояние подписок | Consultar pedidos de pagamento, clientes e estado das assinaturas |
| 差异内容超过 256 KB，已截断显示。 | The diff exceeds 256 KB and has been truncated. | 差分が 256 KB を超えたため、切り詰めて表示しています。 | El diff supera los 256 KB y se ha truncado. | Le contenu du diff dépasse 256 Ko et son affichage a été tronqué. | Der Diff überschreitet 256 KB und wurde gekürzt. | Diff превышает 256 КБ, поэтому вывод обрезан. | O diff ultrapassa 256 KB e foi truncado na exibição. |
| 差异预览 | Diff preview | 差分プレビュー | Vista previa del diff | Aperçu du diff | Diff-Vorschau | Предпросмотр diff | Prévia do diff |
| 常规执行（按需确认） | Standard execution (confirm as needed) | 標準実行（必要に応じて確認） | Ejecución estándar (confirmar cuando sea necesario) | Exécution standard (confirmation si nécessaire) | Standardausführung (Bestätigung nach Bedarf) | Обычное выполнение (подтверждение при необходимости) | Execução padrão (confirmar quando necessário) |
| 常用官方 MCP 应用（可选） | Common official MCP apps (optional) | 主な公式 MCP アプリ（任意） | Aplicaciones oficiales de MCP habituales (opcionales) | Applications MCP officielles courantes (facultatif) | Gängige offizielle MCP-Apps (optional) | Популярные официальные приложения MCP (необязательно) | Aplicativos MCP oficiais mais usados (opcional) |
| 常用节奏： | Common schedules: | よく使うスケジュール： | Frecuencias habituales: | Rythmes courants : | Gängige Intervalle: | Частые интервалы: | Agendamentos comuns: |
| 撤销修改 | Discard changes | 変更を破棄 | Descartar cambios | Abandonner les modifications | Änderungen verwerfen | Отменить изменения | Descartar alterações |
| 沉稳管家 | Steady butler | 落ち着いた執事 | Mayordomo sereno | Majordome posé | Gelassener Butler | Спокойный дворецкий | Mordomo sereno |
| 触发标签（Label） | Trigger label (Label) | トリガーラベル（Label） | Etiqueta de activación (Label) | Étiquette de déclenchement (Label) | Trigger-Label (Label) | Метка для срабатывания (Label) | Etiqueta de disparo (Label) |
| 触发方式 | Trigger mode | トリガー方式 | Modo de activación | Mode de déclenchement | Trigger-Modus | Способ срабатывания | Modo de disparo |
| 触发时的执行权限 | Permission when triggered | トリガー時の実行権限 | Permisos de ejecución al activarse | Permissions lors du déclenchement | Ausführungsberechtigung beim Auslösen | Права при срабатывании | Permissão de execução no disparo |
| 创建并进入 | Create and open | 作成して開く | Crear y abrir | Créer et ouvrir | Erstellen und öffnen | Создать и открыть | Criar e abrir |
| 创建并让它打招呼 | Create and let it greet you | 作成してあいさつさせる | Crear y dejar que te salude | Créer et le laisser vous saluer | Erstellen und begrüßen lassen | Создать и поздороваться | Criar e deixar que ele cumprimente você |
| 创建第一个伙伴 | Create your first partner | 最初のパートナーを作成 | Crear tu primer compañero | Créer votre premier partenaire | Ersten Partner erstellen | Создать первого партнёра | Criar seu primeiro parceiro |
| 创建伙伴并打招呼 | Create partner and say hello | パートナーを作成してあいさつ | Crear compañero y saludar | Créer le partenaire et dire bonjour | Partner erstellen und begrüßen | Создать партнёра и поздороваться | Criar parceiro e dizer olá |
| 此 Agent 未公布可选模型，将使用它的默认模型。 | This Agent has not published selectable models; its default model will be used. | この Agent は選択可能なモデルを公開していません。デフォルトモデルを使用します。 | Este Agent no ha publicado modelos seleccionables; se usará su modelo predeterminado. | Cet Agent n’a pas publié de modèles sélectionnables ; son modèle par défaut sera utilisé. | Dieser Agent hat keine auswählbaren Modelle veröffentlicht; sein Standard-Modell wird verwendet. | Этот Agent не предоставил список моделей на выбор; будет использована его модель по умолчанию. | Este Agent não publicou modelos selecionáveis; o modelo padrão dele será usado. |
| 此 Agent 未提供会话列表，当前显示 Kode 已记录的会话。 | This Agent does not provide a session list; showing sessions recorded by Kode. | この Agent はセッション一覧を提供していません。現在は Kode が記録しているセッションを表示しています。 | Este Agent no proporciona una lista de sesiones; se muestran las sesiones registradas por Kode. | Cet Agent ne fournit pas de liste de sessions ; les sessions enregistrées par Kode sont affichées. | Dieser Agent stellt keine Sitzungsliste bereit; angezeigt werden die von Kode erfassten Sitzungen. | Этот Agent не предоставляет список сессий; показаны сессии, записанные Kode. | Este Agent não fornece uma lista de sessões; exibindo as sessões registradas pelo Kode. |
| 此 Agent 未提供可选模型 | This Agent has no selectable models | この Agent は選択可能なモデルを提供していません | Este Agent no ofrece modelos seleccionables | Cet Agent ne propose aucun modèle sélectionnable | Dieser Agent stellt keine auswählbaren Modelle bereit | Этот Agent не предоставляет модели на выбор | Este Agent não oferece modelos selecionáveis |
| 此插件未声明可用内容。 | This plugin declares no available content. | このプラグインは利用可能なコンテンツを宣言していません。 | Este complemento no declara contenido disponible. | Ce plugin ne déclare aucun contenu disponible. | Dieses Plugin deklariert keine verfügbaren Inhalte. | Этот плагин не объявил доступное содержимое. | Este plugin não declara conteúdo disponível. |
| 此电脑 | This computer | このコンピューター | Este equipo | Cet ordinateur | Dieser Rechner | Этот компьютер | Este computador |
| 此电脑已登录但未参与同步，其他设备看不到它 | This computer is signed in but not syncing, so other devices can't see it | このコンピューターはログイン済みですが同期に参加していないため、他のデバイスからは見えません | Este equipo ha iniciado sesión pero no participa en la sincronización, por lo que otros dispositivos no pueden verlo | Cet ordinateur est connecté mais ne participe pas à la synchronisation ; les autres appareils ne le voient pas. | Dieser Rechner ist angemeldet, nimmt aber nicht an der Synchronisierung teil, daher können andere Geräte ihn nicht sehen | На этом компьютере выполнен вход, но он не участвует в синхронизации, поэтому другие устройства его не видят | Este computador está conectado, mas não participa da sincronização, então outros dispositivos não conseguem vê-lo |
| 此计算机 · 本机操作 | This computer · local operations | このコンピューター · ローカル操作 | Este equipo · operaciones locales | Cet ordinateur · opérations locales | Dieser Computer · lokale Vorgänge | Этот компьютер · локальные операции | Este computador · operações locais |
| 此来源标识已在使用，请更换标识。 | This source ID is already in use. Please choose a different one. | このソース ID はすでに使用されています。別の ID に変更してください。 | Este ID de origen ya está en uso. Elige otro. | Cet identifiant de source est déjà utilisé. Veuillez en choisir un autre. | Diese Quell-ID wird bereits verwendet. Bitte wähle eine andere. | Этот идентификатор источника уже используется. Выберите другой. | Este ID de origem já está em uso. Escolha outro. |
| 此启动方式不支持在这里重启本机服务，请在服务部署处重启后重新连接。 | This launch mode can't restart the local service here. Restart it from where the service is deployed, then reconnect. | この起動方法では、ここでローカルサービスを再起動できません。サービスのデプロイ元で再起動してから再接続してください。 | Este modo de inicio no permite reiniciar aquí el servicio local. Reinícialo desde donde está desplegado el servicio y vuelve a conectarte. | Ce mode de lancement ne permet pas de redémarrer le service local ici. Redémarrez-le là où le service est déployé, puis reconnectez-vous. | Dieser Startmodus unterstützt den Neustart des lokalen Dienstes hier nicht. Starte ihn dort neu, wo der Dienst bereitgestellt ist, und verbinde dich erneut. | При этом способе запуска нельзя перезапустить локальный сервис отсюда. Перезапустите его там, где развёрнут сервис, и подключитесь заново. | Este modo de inicialização não permite reiniciar o serviço local aqui. Reinicie-o onde o serviço foi implantado e reconecte-se. |
| 此头像暂无配套背景 | No matching background for this avatar yet | このアバターに対応する背景はまだありません | Este avatar aún no tiene fondo a juego | Aucun fond assorti pour cet avatar pour l’instant | Zu diesem Avatar gibt es noch keinen passenden Hintergrund | Для этого аватара пока нет подходящего фона | Ainda não há fundo correspondente para este avatar |
| 此主机的 Kode 服务版本较旧，更新 Kode 服务后才能逐项启停插件。 | The Kode service on this host is outdated. Update the Kode service to enable or disable plugins individually. | このホストの Kode サービスはバージョンが古いため、プラグインを個別に有効化・無効化するには Kode サービスの更新が必要です。 | El servicio de Kode en este host es antiguo. Actualiza el servicio de Kode para poder activar o desactivar complementos uno por uno. | Le service Kode de cet hôte est obsolète. Mettez à jour le service Kode pour activer ou désactiver les plugins individuellement. | Die Kode-Dienstversion auf diesem Host ist veraltet. Aktualisiere den Kode-Dienst, um Plugins einzeln aktivieren oder deaktivieren zu können. | Служба Kode на этом хосте устарела. Обновите службу Kode, чтобы включать и отключать плагины по отдельности. | O serviço Kode neste Host está desatualizado. Atualize o serviço Kode para ativar ou desativar plugins individualmente. |
| 此主机的 Kode 服务版本较旧，暂不支持逐项启停插件。 | The Kode service on this host is older and can't toggle individual plugins yet. | このホストの Kode サービスはバージョンが古く、プラグインの個別の有効化・無効化にはまだ対応していません。 | El servicio de Kode en este host es antiguo y aún no permite activar o desactivar complementos uno por uno. | Le service Kode de cet hôte est trop ancien et ne permet pas encore d’activer ou de désactiver les plugins individuellement. | Die Kode-Dienstversion auf diesem Host ist veraltet und unterstützt das einzelne Aktivieren oder Deaktivieren von Plugins noch nicht. | Служба Kode на этом хосте устарела и пока не поддерживает включение и отключение плагинов по отдельности. | O serviço Kode neste Host é antigo e ainda não permite ativar ou desativar plugins individualmente. |
| 此主机暂无可同步的 Agent。 | This host has no Agents to sync yet. | このホストには同期可能な Agent がまだありません。 | Este host aún no tiene Agents para sincronizar. | Aucun Agent à synchroniser sur cet hôte pour l’instant. | Auf diesem Host gibt es noch keine Agenten zum Synchronisieren. | На этом хосте пока нет Agent для синхронизации. | Ainda não há Agents para sincronizar neste Host. |
| 从参与的 TAPD 项目选择默认项目 | Choose a default project from your TAPD projects | 参加している TAPD プロジェクトからデフォルトプロジェクトを選択 | Elegir un proyecto predeterminado entre tus proyectos de TAPD | Choisir un projet par défaut parmi vos projets TAPD | Standardprojekt aus deinen TAPD-Projekten auswählen | Выберите проект по умолчанию среди проектов TAPD, в которых вы участвуете | Escolher um projeto padrão entre seus projetos TAPD |
| 从当前对话拉出新分支 | Create a new branch from the current conversation | 現在の会話から新しいブランチを作成 | Crear una rama nueva desde la conversación actual | Créer une branche à partir de la conversation actuelle | Neuen Branch aus dem aktuellen Gespräch erstellen | Создать новую ветку из текущего диалога | Criar uma nova branch a partir da conversa atual |
| 从所选分支创建独立工作目录，新会话仍归入当前项目。原目录的未提交改动会保留在原处。 | Create an isolated working directory from the selected branch; the new session still belongs to the current project. Uncommitted changes in the original directory stay where they are. | 選択したブランチから独立した作業ディレクトリを作成します。新しいセッションは現在のプロジェクトに属したままです。元のディレクトリの未コミットの変更はそのまま残ります。 | Crea un directorio de trabajo aislado desde la rama seleccionada; la sesión nueva seguirá perteneciendo al proyecto actual. Los cambios sin confirmar del directorio original se conservan donde están. | Créer un répertoire de travail isolé à partir de la branche sélectionnée ; la nouvelle session reste rattachée au projet actuel. Les modifications non validées du répertoire d’origine restent là où elles sont. | Aus dem gewählten Branch ein eigenes Arbeitsverzeichnis erstellen; die neue Sitzung bleibt dem aktuellen Projekt zugeordnet. Nicht committete Änderungen im ursprünglichen Verzeichnis bleiben an Ort und Stelle. | Создать отдельный рабочий каталог из выбранной ветки; новая сессия останется в текущем проекте. Незафиксированные изменения в исходном каталоге останутся на месте. | Criar um diretório de trabalho isolado a partir da branch selecionada; a nova sessão ainda pertence ao projeto atual. As alterações não commitadas no diretório original permanecem onde estão. |
| 从最近企微会话选择 | Choose from recent WeCom chats | 最近の WeCom チャットから選択 | Elegir entre chats recientes de WeCom | Choisir parmi les conversations WeCom récentes | Aus letzten WeCom-Chats auswählen | Выбрать из недавних чатов WeCom | Escolher entre conversas recentes do WeCom |
| 打开 DSH 原生设置 | Open DSH native settings | DSH のネイティブ設定を開く | Abrir la configuración nativa de DSH | Ouvrir les paramètres natifs de DSH | Native DSH-Einstellungen öffnen | Открыть нативные настройки DSH | Abrir configurações nativas do DSH |
| 打开会话后即可应用头像与背景。 | Open a session to apply the avatar and background. | — | — | — | — | — | — |
| 打开审批 | Open approvals | — | — | — | — | — | — |
| 打开授权链接 | Open authorization link | — | — | — | — | — | — |
| 打开完整看板 | Open full board | — | — | — | — | — | — |
| 代码 | Code | — | — | — | — | — | — |
| 代码与开发 | Code & development | — | — | — | — | — | — |
| 带点机灵和恰到好处的幽默感，干活靠谱但不沉闷 | A bit of wit and just the right amount of humor; reliable without being dull | — | — | — | — | — | — |
| 待回答 | Awaiting answer | — | — | — | — | — | — |
| 待确认 | Awaiting confirmation | — | — | — | — | — | — |
| 待审批 (—) | Awaiting approval (—) | — | — | — | — | — | — |
| 待审批记忆 | Memories awaiting review | — | — | — | — | — | — |
| 当前 Agent 不支持中途插话，请保留排队发送。 | The current Agent does not support mid-turn interjections; keep queued sending. | — | — | — | — | — | — |
| 当前 Agent 会用交接技能整理目标、进度和待办，目标 Agent 将在同一工作区根据交接稿继续。 | The current Agent will use the handoff Skill to organize the goal, progress and to-dos; the target Agent will continue from the handoff notes in the same workspace. | — | — | — | — | — | — |
| 当前 Kode 服务版本较旧，更新后即可使用完整看板功能。 | The current Kode service is outdated. Update it to use the full board features. | — | — | — | — | — | — |
| 当前 Kode 服务不支持自定义命名。更新服务后即可设置。 | The current Kode service doesn't support custom naming. Update the service to set it. | — | — | — | — | — | — |
| 当前插件没有需要登录的 MCP。 | The current plugin has no MCP that needs login. | — | — | — | — | — | — |
| 当前服务尚不支持自动部署，请更新服务或填写已有远端 dsh 的访问链接。 | The current service doesn't support automatic deployment yet. Update the service or enter the access URL of an existing remote dsh. | — | — | — | — | — | — |
| 当前环境不允许访问剪贴板，请选中文本手动复制。 | This environment doesn't allow clipboard access. Select the text and copy it manually. | — | — | — | — | — | — |
| 当前环境不支持系统通知 | This environment does not support system notifications | — | — | — | — | — | — |
| 当前会话的工作区不是 Git 仓库。 | The current session's workspace is not a Git repository. | — | — | — | — | — | — |
| 当前会话已开始，新建会话后可切换模式 | This session has already started; you can switch modes in a new session | — | — | — | — | — | — |
| 当前连接的主机需返回此计算机后编辑，其他主机可直接管理。 | To edit the currently connected host, return to this computer first. Other hosts can be managed directly. | — | — | — | — | — | — |
| 当前没有 Goal | No Goal yet | — | — | — | — | — | — |
| 当前没有被忽略文件拦下的可清理工作树 | No cleanable worktrees blocked by ignored files | — | — | — | — | — | — |
| 当前没有进行中的未合入 Worktree | No in-progress unmerged Worktree | — | — | — | — | — | — |
| 当前没有可清理的已同步或失效 Worktree | No synced or stale Worktree to clean up | — | — | — | — | — | — |
| 当前没有满足安全自动清理条件的工作树 | No worktrees meet the safe auto-cleanup conditions | — | — | — | — | — | — |
| 当前提交 | Current commit | — | — | — | — | — | — |
| 当前暂无独立的分支 Worktree | No separate branch Worktree yet | — | — | — | — | — | — |
| 当前主机 | Current host | — | — | — | — | — | — |
| 当前主机尚未提供 worktree 创建能力，请先更新 Kode 服务。 | The current host doesn't support worktree creation yet. Update the Kode service first. | — | — | — | — | — | — |
| 当前状态说明 | Current status | — | — | — | — | — | — |
| 当这件事发生 | When this happens | — | — | — | — | — | — |
| 导入视频 | Import video | — | — | — | — | — | — |
| 到点或发生这些事时，伙伴会自己开一个会话去处理，结论发到它的主对话，也记在下面的动态里。 | At the scheduled time or when these events happen, the partner opens a session to handle it, sends the result to its main conversation and logs it in the activity below. | — | — | — | — | — | — |
| 登录 Kode 账号 | Sign in to your Kode account | — | — | — | — | — | — |
| 登录成功。 | Signed in. | — | — | — | — | — | — |
| 登录二维码 | Sign-in QR code | — | — | — | — | — | — |
| 登录后在多台电脑与手机之间同步会话、伙伴、头像与背景 | Sign in to sync sessions, partners, avatars and backgrounds across computers and phones | — | — | — | — | — | — |
| 登录已完成。 | Sign-in complete. | — | — | — | — | — | — |
| 登录状态不可用 | Sign-in status unavailable | — | — | — | — | — | — |
| 登录状态未知 | Sign-in status unknown | — | — | — | — | — | — |
| 等待 | Waiting | — | — | — | — | — | — |
| 等待 / 计划 | Waiting / planned | — | — | — | — | — | — |
| 等待对方回复 | Awaiting reply | — | — | — | — | — | — |
| 等待服务恢复超时，请检查服务状态后重新连接。 | Timed out waiting for the service to recover. Check the service status and reconnect. | — | — | — | — | — | — |
| 等待更新并同步 | Awaiting update and sync | — | — | — | — | — | — |
| 等待会话消息… | Waiting for session messages… | — | — | — | — | — | — |
| 等待你的操作 | Awaiting your action | — | — | — | — | — | — |
| 等待你回答问题 | Awaiting your answer | — | — | — | — | — | — |
| 等待你确认操作 | Awaiting your confirmation | — | — | — | — | — | — |
| 等待你在授权页面完成操作。 | Waiting for you to finish on the authorization page. | — | — | — | — | — | — |
| 等待启动 | Waiting to start | — | — | — | — | — | — |
| 等待远端会话消息… | Waiting for remote session messages… | — | — | — | — | — | — |
| 等你处理 | Needs you | — | — | — | — | — | — |
| 点击编辑资料 | Click to edit profile | — | — | — | — | — | — |
| 点击开始对话 | Click to start a conversation | — | — | — | — | — | — |
| 电源 | Power | — | — | — | — | — | — |
| 靛蓝星云 | Indigo Nebula | — | — | — | — | — | — |
| 调用工具 | Tool call | — | — | — | — | — | — |
| 调用你在 Zapier 中编排的自动化动作 | Run the automations you set up in Zapier | — | — | — | — | — | — |
| 调用失败 | Call failed | — | — | — | — | — | — |
| 订阅中 | Subscribing | — | — | — | — | — | — |
| 定时巡检 Cron（可选，留空则用 Webhook/MCP 触发） | Scheduled check Cron (optional, leave blank to trigger via Webhook/MCP) | — | — | — | — | — | — |
| 独立 worktree | Separate worktree | — | — | — | — | — | — |
| 读取 Git 状态失败 | Failed to read Git status | — | — | — | — | — | — |
| 读取并更新 GitLab Issue 与 Merge Request | Read and update GitLab Issues and Merge Requests | — | — | — | — | — | — |
| 读取失败（HTTP  | Read failed (HTTP  | — | — | — | — | — | — |
| 读取未完成 | Read incomplete | — | — | — | — | — | — |
| 读取文件 | Read file | — | — | — | — | — | — |
| 读写 Jira Issue 与 Confluence 文档 | Read and write Jira Issues and Confluence docs | — | — | — | — | — | — |
| 断开 | Disconnect | — | — | — | — | — | — |
| 对端会话 | Peer session | — | — | — | — | — | — |
| 对话引导创建伙伴 | Create a partner with a guided chat | — | — | — | — | — | — |
| 对外消息（企业微信等） | Outbound messages (WeCom, etc.) | — | — | — | — | — | — |
| 对外消息先起草 | Draft outbound messages first | — | — | — | — | — | — |
| 二 | Tue | — | — | — | — | — | — |
| 二进制文件，无法以文本方式展示差异。 | This is a binary file, so the diff can't be shown as text. | — | — | — | — | — | — |
| 二维码已过期或取消，请重新生成。 | The QR code expired or was canceled. Generate a new one. | — | — | — | — | — | — |
| 二维码暂不可用。 | The QR code is temporarily unavailable. | — | — | — | — | — | — |
| 发送到企业微信 | Send to WeCom | — | — | — | — | — | — |
| 发送方 | Sender | — | — | — | — | — | — |
| 发送失败 | Send failed | — | — | — | — | — | — |
| 发送消息 | Send message | — | — | — | — | — | — |
| 发送验证码 | Send verification code | — | — | — | — | — | — |
| 发送于 | Sent at | — | — | — | — | — | — |
| 发送中… | Sending… | — | — | — | — | — | — |
| 发往 | To | — | — | — | — | — | — |
| 返回 dsh 会话 | Back to dsh session | — | — | — | — | — | — |
| 返回此计算机 | Back to this computer | — | — | — | — | — | — |
| 返回设备会话列表 | Back to device session list | — | — | — | — | — | — |
| 访问模式作用于执行沙箱。 | Access mode applies to the execution sandbox. | — | — | — | — | — | — |
| 放弃更改 | Discard changes | — | — | — | — | — | — |
| 非 Git 仓库 | Not a Git repository | — | — | — | — | — | — |
| 废弃原因（软删除，不再参与检索） | Deprecation reason (soft delete, excluded from search) | — | — | — | — | — | — |
| 分类 | Category | — | — | — | — | — | — |
| 分离的 HEAD | Detached HEAD | デタッチされた HEAD | HEAD desasociado | HEAD détaché | Abgetrennter HEAD | Отсоединённый HEAD | HEAD desanexado |
| 分支与工作树目录 | Branch and worktree directory | — | — | — | — | — | — |
| 否 | No | — | — | — | — | — | — |
| 服务恢复未完成，请重试。 | Service recovery incomplete, please try again. | — | — | — | — | — | — |
| 服务连接异常 | Service connection error | — | — | — | — | — | — |
| 服务已更新并连接 | Service updated and connected | — | — | — | — | — | — |
| 服务已就绪。连接后即可选择远端项目。 | The service is ready. Connect to choose a remote project. | — | — | — | — | — | — |
| 服务已连接 | Service connected | — | — | — | — | — | — |
| 服务已重启 | Service restarted | — | — | — | — | — | — |
| 复制 curl | Copy curl | — | — | — | — | — | — |
| 复制链接 | Copy link | — | — | — | — | — | — |
| 复制密钥 | Copy key | — | — | — | — | — | — |
| 复制命令 | Copy command | — | — | — | — | — | — |
| 复制设备码 | Copy device code | — | — | — | — | — | — |
| 复制失败，请选中文本手动复制。 | Copy failed. Select the text and copy it manually. | — | — | — | — | — | — |
| 该设备当前离线，上线后即可在左侧查看其活跃会话。 | This device is currently offline. Once it's online, you can view its active sessions on the left. | — | — | — | — | — | — |
| 该设备当前离线。 | This device is currently offline. | — | — | — | — | — | — |
| 该设备暂无活跃会话。 | This device has no active sessions. | — | — | — | — | — | — |
| 该项目当前没有独立的分支 Worktree；主目录检出在  | This project has no separate branch Worktree; the main checkout is at  | — | — | — | — | — | — |
| 改完后下次新对话或点「重新打招呼」生效。 | Changes take effect in the next new conversation or when you click "Greet again". | — | — | — | — | — | — |
| 干脆利落 | Straight to the point | — | — | — | — | — | — |
| 高级 | Advanced | — | — | — | — | — | — |
| 高级连接设置 | Advanced connection settings | — | — | — | — | — | — |
| 高级设置 | Advanced settings | — | — | — | — | — | — |
| 高级选项（内外网切换 / OpenAPI 应用密钥） | Advanced options (internal/external network switch / OpenAPI app key) | — | — | — | — | — | — |
| 格式未识别 | Unrecognized format | — | — | — | — | — | — |
| 个人访问令牌 Token（仅保存在本机） | Personal access Token (stored only on this computer) | — | — | — | — | — | — |
| 个性化 | Personalization | — | — | — | — | — | — |
| 给伙伴绑定一个企微智能机器人，单聊或群里 @ 它即可呼叫 | Bind a WeCom bot to the partner, then @mention it in a DM or group to reach it | — | — | — | — | — | — |
| 跟随统计范围 | Follow stats range | — | — | — | — | — | — |
| 跟随头像背景 | Match avatar background | — | — | — | — | — | — |
| 更多角色要求（可选，不填也能在首轮对话里慢慢聊） | More persona details (optional, leave blank to talk it through in the first conversation) | — | — | — | — | — | — |
| 更换文件夹 | Change folder | — | — | — | — | — | — |
| 更新 Kode 服务 | Update Kode service | — | — | — | — | — | — |
| 更新 Kode 服务后可读取各 CLI 的实际授权状态。 | Update the Kode service to read the actual authorization status of each CLI. | — | — | — | — | — | — |
| 更新并部署服务 | Update and deploy service | — | — | — | — | — | — |
| 更新并同步后可查看完整详情。 | Update and sync to view full details. | — | — | — | — | — | — |
| 更新此主机的 Kode 插件后即可执行技能交接。 | Update the Kode plugin on this host to enable Skill handoff. | — | — | — | — | — | — |
| 更新此主机的 Kode 服务后可启停 | Update the Kode service on this host to toggle plugins | — | — | — | — | — | — |
| 更新此主机的 Kode 服务后可识别更多 CLI 配置。 | Update the Kode service on this host to recognize more CLI configs. | — | — | — | — | — | — |
| 更新合回策略失败。 | Failed to update the merge-back policy. | — | — | — | — | — | — |
| 更新了计划 | Updated plan | — | — | — | — | — | — |
| 更新任务 | Update task | — | — | — | — | — | — |
| 更新失败 | Update failed | — | — | — | — | — | — |
| 更新时间 | Updated at | — | — | — | — | — | — |
| 更新中… | Updating… | — | — | — | — | — | — |
| 工具 | Tool | — | — | — | — | — | — |
| 工作区很干净，暂无未暂存变更 | Workspace is clean, no unstaged changes | — | — | — | — | — | — |
| 工作区有未提交改动 | Workspace has uncommitted changes | — | — | — | — | — | — |
| 公网 SaaS（mcp.tapd.cn / api.tapd.cn） | Public SaaS (mcp.tapd.cn / api.tapd.cn) | — | — | — | — | — | — |
| 共享记忆视图 | Shared memory view | — | — | — | — | — | — |
| 共享记忆暂不可用 | Shared memory temporarily unavailable | — | — | — | — | — | — |
| 沟通 | Communication | — | — | — | — | — | — |
| 关闭差异视图 | Close diff view | — | — | — | — | — | — |
| 关联会话正在运行 | Linked session is running | — | — | — | — | — | — |
| 关注 | Watch | — | — | — | — | — | — |
| 关注哪个工作区 | Workspace to watch | — | — | — | — | — | — |
| 关注任务等你处理 | Watched task awaiting your action | — | — | — | — | — | — |
| 关注任务在等你 | Watched task needs you | — | — | — | — | — | — |
| 关注已完成 | Watch completed | — | — | — | — | — | — |
| 关注暂不可用 | Watches temporarily unavailable | — | — | — | — | — | — |
| 管理 | Manage | — | — | — | — | — | — |
| 管理 SSH 主机 | Manage SSH hosts | — | — | — | — | — | — |
| 管理 Workers、DNS 与账户资源 | Manage Workers, DNS and account resources | — | — | — | — | — | — |
| 管理连接器 | Manage connectors | — | — | — | — | — | — |
| 管理全部 Worktree | Manage all Worktrees | — | — | — | — | — | — |
| 管理任务、清单与文档 | Manage tasks, lists and docs | — | — | — | — | — | — |
| 还没有。第一个单聊或 @ 机器人的人会自动成为管理员 | Not yet. The first person to DM or @ the bot becomes the admin automatically | — | — | — | — | — | — |
| 还没有伙伴。可以点右上角「快速创建」直接上手，或从下面的模板与「对话定制」开始。 | No partners yet. Click "Quick create" in the top right to jump in, or start with a template below or "Customize in chat". | — | — | — | — | — | — |
| 还没有技能 | No Skills yet | — | — | — | — | — | — |
| 还没有技能。到 SkillHub 或这台电脑里挑几个吧。 | No Skills yet. Pick a few from SkillHub or this computer. | — | — | — | — | — | — |
| 还没有自定义头像。可以在 Kode 设置 → 个性化 里创建头像、动画和背景，回来就能选。 | No custom avatars yet. Create avatars, animations, and backgrounds in Kode settings → Personalization, then come back to pick one. | — | — | — | — | — | — |
| 含未提交改动 | With uncommitted changes | — | — | — | — | — | — |
| 含未追踪或被忽略的文件 | Contains untracked or ignored files | — | — | — | — | — | — |
| 合并多少秒内的事件 | Merge events within (seconds) | — | — | — | — | — | — |
| 合回原分支并同步主目录 | Merge back to the original branch and sync the primary directory | — | — | — | — | — | — |
| 横幅风格 | Banner style | — | — | — | — | — | — |
| 后台执行 | Background run | — | — | — | — | — | — |
| 后台执行中 | Running in background | — | — | — | — | — | — |
| 忽略 | Ignore | — | — | — | — | — | — |
| 环境变量（JSON 对象） | Environment variables (JSON object) | — | — | — | — | — | — |
| 环境上下文 | Environment context | — | — | — | — | — | — |
| 恢复会话 | Resume session | — | — | — | — | — | — |
| 恢复原生会话 | Resume native session | — | — | — | — | — | — |
| 会话 Agent | Session Agent | — | — | — | — | — | — |
| 会话规则 | Session rules | — | — | — | — | — | — |
| 会话回调 ID（长连接，群回调 ID 或单聊成员 ID） | Session callback ID (long connection, group callback ID or DM member ID) | — | — | — | — | — | — |
| 会话回复 | Session reply | — | — | — | — | — | — |
| 会话结束 | Session ended | — | — | — | — | — | — |
| 会话连接暂不可用，请重试。 | Session connection is temporarily unavailable. Please try again. | — | — | — | — | — | — |
| 会话名称暂不可用 | Session name temporarily unavailable | — | — | — | — | — | — |
| 会话目标 ·  | Session goal ·  | — | — | — | — | — | — |
| 会话目录暂不可用 | Session directory temporarily unavailable | — | — | — | — | — | — |
| 会话仍在运行 | Session still running | — | — | — | — | — | — |
| 会话通知 | Session notifications | — | — | — | — | — | — |
| 会话头像 | Session avatar | — | — | — | — | — | — |
| 会话头像与背景 | Session avatar and background | — | — | — | — | — | — |
| 会话完成 | Session completed | — | — | — | — | — | — |
| 会话完成一轮 | Session turn completed | — | — | — | — | — | — |
| 会话行为 | Session behavior | — | — | — | — | — | — |
| 会话在等人处理 | Session awaiting action | — | — | — | — | — | — |
| 伙伴读取失败，点击重试 | Failed to load partner, click to retry | — | — | — | — | — | — |
| 伙伴看板 | Partner board | — | — | — | — | — | — |
| 伙伴空间目录 | Partner space directory | — | — | — | — | — | — |
| 伙伴每次要做什么 | What the partner should do each time | — | — | — | — | — | — |
| 伙伴设置 | Partner settings | — | — | — | — | — | — |
| 伙伴头像 | Partner avatar | — | — | — | — | — | — |
| 伙伴要发出去的消息会先放进伙伴页的「待你处理」，你改好、点发送才会发出。 | Messages the partner wants to send first go to "Awaiting your action" on the partner page; you edit them and click Send before they go out. | — | — | — | — | — | — |
| 伙伴已保存，但没能确认它的编号，请到伙伴页查看。 | The partner was saved, but its ID could not be confirmed. Check the partners page. | — | — | — | — | — | — |
| 伙伴预览 | Partner preview | — | — | — | — | — | — |
| 伙伴预览缺少名字，请让对话补上。 | The partner preview is missing a name. Ask the conversation to add one. | — | — | — | — | — | — |
| 伙伴暂不可用 | Partner temporarily unavailable | — | — | — | — | — | — |
| 伙伴自己的空间（推荐，自动隔离记忆与技能） | Partner's own space (recommended, isolates memory and Skills automatically) | — | — | — | — | — | — |
| 伙伴自己维护这块任务板；关联了执行会话的任务，会话完成、提问、卡住或到期时 Kode 会提醒它跟进。你也可以在这里加任务或改状态。 | The partner maintains this board itself. For tasks linked to an execution session, Kode prompts it to follow up when the session completes, asks a question, stalls or the task is due. You can add tasks or change their status here too. | — | — | — | — | — | — |
| 或者填写路径 | Or enter a path | — | — | — | — | — | — |
| 机器人 | Bot | — | — | — | — | — | — |
| 基本资料 | Basic info | — | — | — | — | — | — |
| 极光青翠 | Aurora Teal | — | — | — | — | — | — |
| 极简模式 | Minimal mode | — | — | — | — | — | — |
| 计划待审 | Plan awaiting review | — | — | — | — | — | — |
| 计划等待你审阅 | Plan waiting for your review | — | — | — | — | — | — |
| 计划确认 | Plan confirmation | — | — | — | — | — | — |
| 记录日期 | Recorded date | — | — | — | — | — | — |
| 记忆库还是空的 | Memory store is still empty | — | — | — | — | — | — |
| 记忆上下文 | Memory context | — | — | — | — | — | — |
| 记忆正文 | Memory content | — | — | — | — | — | — |
| 技能来自 SkillHub（lightmake.site），由第三方发布；安装前可在 SkillHub 查看说明。 | Skills come from SkillHub (lightmake.site) and are published by third parties; you can review the details on SkillHub before installing. | — | — | — | — | — | — |
| 技能目录读取失败。 | Failed to read the Skills directory. | — | — | — | — | — | — |
| 技能暂不可用 | Skills temporarily unavailable | — | — | — | — | — | — |
| 继续对话 | Continue conversation | — | — | — | — | — | — |
| 加载更多会话 | Load more sessions | — | — | — | — | — | — |
| 加载更多提交失败 | Failed to load more commits | — | — | — | — | — | — |
| 加载中… | Loading… | — | — | — | — | — | — |
| 监控与分析 | Monitoring & analytics | — | — | — | — | — | — |
| 监听本地 Git 工作区 | Watch local Git workspace | — | — | — | — | — | — |
| 监听频道中的每一条新消息 | Watch every new message in the channel | — | — | — | — | — | — |
| 检测到已安装 gh，但尚未登录；在终端运行 gh auth login 后伙伴即可直接操作 GitHub。 | The gh CLI is installed but not signed in; run gh auth login in a terminal and the partner can work with GitHub directly. | — | — | — | — | — | — |
| 检查服务 | Check service | — | — | — | — | — | — |
| 检查更新 | Check for updates | — | — | — | — | — | — |
| 检查旧版轮询 | Check legacy polling | — | — | — | — | — | — |
| 检查失败 | Check failed | — | — | — | — | — | — |
| 检查中 | Checking | — | — | — | — | — | — |
| 检查中… | Checking… | — | — | — | — | — | — |
| 检索会议纪要与转写记录 | Search meeting notes and transcripts | — | — | — | — | — | — |
| 检索日志、指标与告警监控 | Search logs, metrics, and monitoring alerts | — | — | — | — | — | — |
| 简洁背景 | Simple background | — | — | — | — | — | — |
| 将来源同步到可用 Agent 后读取各 CLI 的实际授权状态。 | Sync sources to available Agents, then read each CLI's actual authorization status. | — | — | — | — | — | — |
| 交接已完成，请切回原主机查看目标会话。 | Handoff complete. Switch back to the original host to view the target session. | — | — | — | — | — | — |
| 角色说明（摘要显示在资料卡上） | Persona (summary shown on the profile card) | — | — | — | — | — | — |
| 脚注 | Footnotes | — | — | — | — | — | — |
| 接收方 | Recipient | — | — | — | — | — | — |
| 结合本机 gh 账号操作 PR/Issue，监听仓库提交与 Webhook | Use the local gh account for PR/Issue, and watch repo commits and Webhook | — | — | — | — | — | — |
| 结束 | End | — | — | — | — | — | — |
| 解绑 PalmX | Unbind PalmX | — | — | — | — | — | — |
| 今日 Token | Today's Token | — | — | — | — | — | — |
| 仅监听分支（可选） | Only watch this branch (optional) | — | — | — | — | — | — |
| 仅可从已完成至少一轮对话的会话拉出分支。 | Only sessions that have completed at least one turn can be forked. | — | — | — | — | — | — |
| 仅清理工作区干净、无未推送提交且会话已离线的已同步目录。 | Only cleans synced directories with a clean workspace, no unpushed commits, and offline sessions. | — | — | — | — | — | — |
| 仅用于连接已手工部署的 dsh | Only for connecting to a manually deployed dsh | — | — | — | — | — | — |
| 仅在使用 DeepSeek 内置模型或原生服务时需要 | Only needed with DeepSeek built-in models or native services | — | — | — | — | — | — |
| 进度连接暂时中断，正在重连；部署仍在继续。 | Progress connection temporarily lost; reconnecting. Deployment is still running. | — | — | — | — | — | — |
| 进行中 (—) | In progress (—) | — | — | — | — | — | — |
| 旧版：按会话绑定（填上面的 Bot ID 保存即可升级） | Legacy: bound per session (enter the Bot ID above and save to upgrade) | — | — | — | — | — | — |
| 旧版轮询设置 | Legacy polling settings | — | — | — | — | — | — |
| 旧版群消息轮询 | Legacy group message polling | — | — | — | — | — | — |
| 拒绝原因（将额外扣除 0.5 能量） | Reject reason (extra 0.5 energy will be deducted) | — | — | — | — | — | — |
| 绝对路径 | Absolute path | — | — | — | — | — | — |
| 开发 | Development | — | — | — | — | — | — |
| 开始 | Start | — | — | — | — | — | — |
| 开始交接 | Start handoff | — | — | — | — | — | — |
| 看板暂无待办，可在下方快速记录。 | No to-dos on the board yet. Add one quickly below. | — | — | — | — | — | — |
| 看一下这次改动有没有明显问题，有的话列出来；没有就说“没问题”。 | Look for obvious problems in this change and list them; if there are none, say "No problems". | — | — | — | — | — | — |
| 靠谱同事 | Reliable colleague | — | — | — | — | — | — |
| 可清理 (—) | Cleanable (—) | — | — | — | — | — | — |
| 可选，记录归档原因 | Optional, note the reason for archiving | — | — | — | — | — | — |
| 可以修正连接信息后重试。 | Fix the connection details and try again. | — | — | — | — | — | — |
| 可执行文件 | Executable | — | — | — | — | — | — |
| 空闲就绪 | Idle and ready | — | — | — | — | — | — |
| 口吻补充 / 称呼习惯（可选） | Tone notes / address preferences (optional) | — | — | — | — | — | — |
| 跨设备同步与远程切换 | Sync across devices and switch remotely | — | — | — | — | — | — |
| 快速创建 | Quick create | — | — | — | — | — | — |
| 快速新增任务 | Quick add task | — | — | — | — | — | — |
| 垃圾或无效记忆 | Junk or invalid memory | — | — | — | — | — | — |
| 拉出分支失败。 | Failed to fork the session. | — | — | — | — | — | — |
| 拉黑原因（将额外扣除 2.0 能量） | Block reason (extra 2.0 energy will be deducted) | — | — | — | — | — | — |
| 拉取企微会话 | Fetch WeCom sessions | — | — | — | — | — | — |
| 拉取项目 / 测试 | Fetch projects / test | — | — | — | — | — | — |
| 来源位置 | Source location | — | — | — | — | — | — |
| 来源详情 | Source details | — | — | — | — | — | — |
| 来自 | From | — | — | — | — | — | — |
| 离线 | Offline | — | — | — | — | — | — |
| 理由： | Reason: | — | — | — | — | — | — |
| 例如 wrXXXX 或 userid | e.g. wrXXXX or userid | — | — | — | — | — | — |
| 例如：0 9 * * 1-5（工作日早上 9 点） | e.g. 0 9 * * 1-5 (9 AM on weekdays) | — | — | — | — | — | — |
| 例如：70139249 | e.g. 70139249 | — | — | — | — | — | — |
| 例如：70139249（设置后查需求/Bug 无需每次输入项目 ID） | e.g. 70139249 (once set, no need to enter a project ID for story/Bug queries) | — | — | — | — | — | — |
| 例如：帮我盯项目进度、整理周报和回复群消息 | e.g. Track project progress, write weekly reports, and reply to group messages | — | — | — | — | — | — |
| 例如：大管家、值班助手、PR 审校员 | e.g. Chief butler, on-call assistant, PR reviewer | — | — | — | — | — | — |
| 例如：回复尽量精炼，先给结论再给细节；改代码前先提方案… | e.g. Keep replies concise, lead with the conclusion, then details; propose a plan before changing code… | — | — | — | — | — | — |
| 例如：叫我「老王」、尽量用短句口语、少用感叹号、别老用 1/2/3 列清单 | e.g. Call me "Alex", use short casual sentences, avoid exclamation marks, and don't always use 1/2/3 lists | — | — | — | — | — | — |
| 例如：开发服务器 | e.g. Development server | — | — | — | — | — | — |
| 例如：内容过时或过于具体 | e.g. Outdated or overly specific | — | — | — | — | — | — |
| 例如：腾讯刷掌出海 | e.g. Tencent Palm Pay overseas expansion | — | — | — | — | — | — |
| 例如：提交后做代码审查 | e.g. Review code after commits | — | — | — | — | — | — |
| 例如：响应企业微信研发群消息 | e.g. Respond to WeCom engineering group messages | — | — | — | — | — | — |
| 例如：已过时或被新规则替代 | e.g. Outdated or replaced by a new rule | — | — | — | — | — | — |
| 例如：用于查生产日志或更新项目 Wiki | e.g. For checking production logs or updating the project Wiki | — | — | — | — | — | — |
| 例如：Acme Corp | e.g. Acme Corp | — | — | — | — | — | — |
| 例如：bot-alerts | e.g. bot-alerts | — | — | — | — | — | — |
| 例如：CI 构建失败告警、Sentry 异常回调、表单提交 | e.g. CI build failure alerts, Sentry exception callbacks, form submissions | — | — | — | — | — | — |
| 例如：Codex / Tcodex | e.g. Codex / Tcodex | — | — | — | — | — | — |
| 例如：ENG | e.g. ENG | — | — | — | — | — | — |
| 例如：eng-alerts | e.g. eng-alerts | — | — | — | — | — | — |
| 例如：Engineering | e.g. Engineering | — | — | — | — | — | — |
| 例如：main（留空表示全部分支） | e.g. main (leave blank for all branches) | — | — | — | — | — | — |
| 例如：ops-bot | e.g. ops-bot | — | — | — | — | — | — |
| 例如：org/repo-name | e.g. org/repo-name | — | — | — | — | — | — |
| 例如：wr_xxxx 或成员 userid | e.g. wr_xxxx or a member userid | — | — | — | — | — | — |
| 例如：wr_xxxx；伙伴设为「先起草」时会先给你确认 | e.g. wr_xxxx; if the partner is set to "Draft first", it will ask you to confirm first | — | — | — | — | — | — |
| 连接 SSH 主机 | Connect to SSH host | — | — | — | — | — | — |
| 连接并选择文件夹 | Connect and choose a folder | — | — | — | — | — | — |
| 连接后单聊给机器人发一条文本或在目标群 @ 机器人，再点「刷新状态」查看会话 ID 和发送人 ID。 | After connecting, send the bot a text in a DM or @ the bot in the target group, then click "Refresh status" to see the chat ID and sender ID. | — | — | — | — | — | — |
| 连接或订阅失败 | Connection or subscription failed | — | — | — | — | — | — |
| 连接器分类 | Connector categories | — | — | — | — | — | — |
| 连接器已更新。 | Connector updated. | — | — | — | — | — | — |
| 连接器已接入并生效。 | Connector connected and active. | — | — | — | — | — | — |
| 连接器自动绑定 | Auto-linked to connector | — | — | — | — | — | — |
| 连接异常 | Connection error | — | — | — | — | — | — |
| 连接中 | Connecting | — | — | — | — | — | — |
| 连接中断 | Connection lost | — | — | — | — | — | — |
| 列 | List | — | — | — | — | — | — |
| 另一个会话 | Another session | — | — | — | — | — | — |
| 浏览器上下文 | Browser context | — | — | — | — | — | — |
| 浏览器授权 | Browser authorization | — | — | — | — | — | — |
| 留空：保存后第一个单聊或 @ 机器人的人自动成为允许成员 | Leave blank: the first person to DM or @ the bot after saving becomes an allowed member | — | — | — | — | — | — |
| 留空保留已有连接 | Leave blank to keep the existing connection | — | — | — | — | — | — |
| 留空使用默认 SSH 配置 | Leave blank to use the default SSH configuration | — | — | — | — | — | — |
| 留空使用默认路径；避免在 /tmp 创建会话工作区。 | Leave blank to use the default path; avoid creating session workspaces in /tmp. | — | — | — | — | — | — |
| 留空自动生成 | Leave blank to generate automatically | — | — | — | — | — | — |
| 鎏金暖阳 | Golden sunlight | — | — | — | — | — | — |
| 六 | Sat | — | — | — | — | — | — |
| 轮换后旧密钥会立即失效，确定轮换？ | The old key stops working immediately after rotation. Rotate it? | — | — | — | — | — | — |
| 轮换密钥 | Rotate key | — | — | — | — | — | — |
| 轮询间隔（10–300 秒） | Polling interval (10–300 seconds) | — | — | — | — | — | — |
| 没完成 | Not finished | — | — | — | — | — | — |
| 没有可恢复会话的 CLI Agent。 | No CLI Agent has a resumable session. | — | — | — | — | — | — |
| 没有匹配的 Worktree 分支或项目 | No matching Worktree branches or projects | — | — | — | — | — | — |
| 没有匹配的分支 | No matching branches | — | — | — | — | — | — |
| 没有匹配的记忆 | No matching memories | — | — | — | — | — | — |
| 没有匹配的历史会话。 | No matching past sessions. | — | — | — | — | — | — |
| 没有匹配的连接器或应用，换个关键词试试，或选择「自定义 MCP」通过 URL 接入。 | No matching connectors or apps. Try another keyword, or select "Custom MCP" to connect via URL. | — | — | — | — | — | — |
| 没有匹配的项目 | No matching projects | — | — | — | — | — | — |
| 没有找到相关技能，换个关键词试试。 | No relevant skills found. Try another keyword. | — | — | — | — | — | — |
| 没有指定工作区的伙伴，会在这里各有一个文件夹。已有的文件不会自动搬过去。 | Partners without a specified workspace each get a folder here. Existing files won't be moved automatically. | — | — | — | — | — | — |
| 每次完成都通知 | Notify on every completion | — | — | — | — | — | — |
| 每个工作日 | Every weekday | — | — | — | — | — | — |
| 每个工作日 09:00 | Every weekday 09:00 | — | — | — | — | — | — |
| 每个工作日 18:00 | Every weekday 18:00 | — | — | — | — | — | — |
| 每天 | Every day | — | — | — | — | — | — |
| 每天 09:00 | Every day 09:00 | — | — | — | — | — | — |
| 每小时 | Every hour | — | — | — | — | — | — |
| 每小时最多运行 | Max runs per hour | — | — | — | — | — | — |
| 每周五 17:00 | Every Friday 17:00 | — | — | — | — | — | — |
| 每周一 09:00 | Every Monday 09:00 | — | — | — | — | — | — |
| 免打扰 | Do not disturb | — | — | — | — | — | — |
| 免打扰时段 | Do not disturb hours | — | — | — | — | — | — |
| 描述伙伴收到事件后的分析、回复与汇报规范… | Describe how the partner should analyze, reply, and report after receiving an event… | — | — | — | — | — | — |
| 名称 | Name | — | — | — | — | — | — |
| 名称、工作区或原生会话 ID | Name, workspace, or native session ID | — | — | — | — | — | — |
| 模型（可选） | Model (optional) | — | — | — | — | — | — |
| 模型读取失败 | Failed to load models | — | — | — | — | — | — |
| 模型设置 | Model settings | — | — | — | — | — | — |
| 模型与参数 | Model and parameters | — | — | — | — | — | — |
| 默认伙伴 | Default partner | — | — | — | — | — | — |
| 默认机器人长连接（可选） | Default bot long connection (optional) | — | — | — | — | — | — |
| 默认项目 ID（workspace_id，可选） | Default project ID (workspace_id, optional) | — | — | — | — | — | — |
| 目标 | Goal | — | — | — | — | — | — |
| 目标 Agent | Target Agent | — | — | — | — | — | — |
| 目标 chat_id | Target chat_id | — | — | — | — | — | — |
| 目标受阻 | Goal blocked | — | — | — | — | — | — |
| 目标预算已用完 | Goal budget exhausted | — | — | — | — | — | — |
| 目标主机 | Target host | — | — | — | — | — | — |
| 目标主机上的授权任务已更换，请重新登录。 | The authorization task on the target host has changed. Please sign in again. | — | — | — | — | — | — |
| 目标主机终端登录 | Terminal login on target host | — | — | — | — | — | — |
| 目前没有正在执行的任务 | No tasks currently running | — | — | — | — | — | — |
| 哪里的会话 | Which sessions | — | — | — | — | — | — |
| 内置 Agent | Built-in Agent | — | — | — | — | — | — |
| 能量上限  | Energy cap  | — | — | — | — | — | — |
| 霓虹赛博 | Neon cyber | — | — | — | — | — | — |
| 你 | You | — | — | — | — | — | — |
| 排查线上报错及关联事件栈 | Investigate production errors and related event stacks | — | — | — | — | — | — |
| 配对会话服务 | Pair session service | — | — | — | — | — | — |
| 配对码已过期，请重新生成。 | Pairing code expired. Generate a new one. | — | — | — | — | — | — |
| 配方 | Recipe | — | — | — | — | — | — |
| 配置创建 | Configure and create | — | — | — | — | — | — |
| 配置主机  | Configure host  | — | — | — | — | — | — |
| 批量拒绝 | Bulk reject | — | — | — | — | — | — |
| 批量清理失败。 | Bulk cleanup failed. | — | — | — | — | — | — |
| 批准并开始 | Approve and start | — | — | — | — | — | — |
| 批准待审批提议后，记忆会出现在这里并可供所有 Agent 搜索。 | After you approve a pending proposal, the memory appears here and can be searched by all Agents. | — | — | — | — | — | — |
| 批准计划 | Approve plan | — | — | — | — | — | — |
| 偏好 | Preference | — | — | — | — | — | — |
| 频道 / 子区（可选） | Channel / thread (optional) | — | — | — | — | — | — |
| 频道（可选） | Channel (optional) | — | — | — | — | — | — |
| 普通文本 | Plain text | — | — | — | — | — | — |
| 其他插件事件 | Other plugin events | — | — | — | — | — | — |
| 企微 | WeCom | — | — | — | — | — | — |
| 企微会话 chat_id（旧版轮询） | WeCom chat_id (legacy polling) | — | — | — | — | — | — |
| 企微授权已过期，请按下方提示完成授权 | WeCom authorization expired, follow the steps below to complete authorization | — | — | — | — | — | — |
| 企业微信 | WeCom | — | — | — | — | — | — |
| 企业微信机器人 | WeCom bot | — | — | — | — | — | — |
| 企业微信机器人桥接暂不可用 | WeCom bot bridge is temporarily unavailable | — | — | — | — | — | — |
| 企业微信机器人收到消息 | WeCom bot received a message | — | — | — | — | — | — |
| 企业微信消息权限提示： | WeCom message permission notice: | — | — | — | — | — | — |
| 启动参数（JSON 数组） | Launch arguments (JSON array) | — | — | — | — | — | — |
| 启动服务 | Start service | — | — | — | — | — | — |
| 启动中 | Starting | — | — | — | — | — | — |
| 启用 | Enable | — | — | — | — | — | — |
| 启用旧版轮询 | Enable legacy polling | — | — | — | — | — | — |
| 启用连接器 | Enable connector | — | — | — | — | — | — |
| 启用同步 | Enable sync | — | — | — | — | — | — |
| 起点 | Base | — | — | — | — | — | — |
| 起始分支 | Base branch | — | — | — | — | — | — |
| 前往系统设置 | Go to system settings | — | — | — | — | — | — |
| 前往主机与服务 | Go to hosts & services | — | — | — | — | — | — |
| 强制删除该工作树 | Force delete this worktree | — | — | — | — | — | — |
| 切换 Kode 账号下的其他设备 | Switch to another device on the Kode account | — | — | — | — | — | — |
| 轻松风趣 | Light and witty | — | — | — | — | — | — |
| 清除本机自存凭证 | Clear locally saved credentials | — | — | — | — | — | — |
| 清空此会话的上下文，保留会话和设置 | Clear this session's context, keeping the session and settings | — | — | — | — | — | — |
| 清理 Worktree 失败。 | Failed to clean up Worktree. | — | — | — | — | — | — |
| 清理已同步/失效项 | Clean up synced/stale items | — | — | — | — | — | — |
| 请从左侧边栏选择该设备上的伙伴或工作区会话，即可实时查看历史并继续对话。 | Select a partner or workspace session on this device from the left sidebar to view history live and continue the conversation. | — | — | — | — | — | — |
| 请检查 Agent 的安装与登录状态。 | Check that the Agent is installed and logged in. | — | — | — | — | — | — |
| 请检查浏览器与系统的通知设置。 | Check your browser and system notification settings. | — | — | — | — | — | — |
| 请将下方链接粘贴到手机 App 的手动配对页。 | Paste the link below into the mobile app's manual pairing page. | — | — | — | — | — | — |
| 请求回答、计划确认或操作审批时提醒 | Notify when a reply, plan confirmation, or action approval is requested | — | — | — | — | — | — |
| 请求失败，请重试。 | Request failed, please try again. | — | — | — | — | — | — |
| 请使用 Desktop 或支持通知的浏览器。 | Use Desktop or a browser that supports notifications. | — | — | — | — | — | — |
| 请使用该 Agent 在目标主机上提供的登录方式。 | Use the login method provided by this Agent on the target host. | — | — | — | — | — | — |
| 请通过此 Agent 的安装工具更新 | Update through this Agent's installer tool | — | — | — | — | — | — |
| 请先打开此计算机的工作区，再创建素材生成会话。 | Open a workspace on this computer before creating an asset generation session. | — | — | — | — | — | — |
| 请先打开一个会话 | Open a session first | — | — | — | — | — | — |
| 请先打开一个会话。 | Open a session first. | — | — | — | — | — | — |
| 请先切换到此计算机的会话；头像和背景保存在此计算机的共享素材库。 | Switch to a session on this computer first; avatars and backgrounds are stored in this computer's shared asset library. | — | — | — | — | — | — |
| 请先填写中继地址和邮箱。 | Enter the relay address and email first. | — | — | — | — | — | — |
| 请先填写中继服务地址。 | Enter the relay service address first. | — | — | — | — | — | — |
| 请先为工作区选择一个可用的 Agent。 | Select an available Agent for the workspace first. | — | — | — | — | — | — |
| 请先选择此会话的 Agent。 | Select an Agent for this session first. | — | — | — | — | — | — |
| 请选择 100 MB 以内的 MP4 视频。 | Choose an MP4 video under 100 MB. | — | — | — | — | — | — |
| 请选择至少一个同步目标。 | Select at least one sync target. | — | — | — | — | — | — |
| 请在浏览器网站设置或 macOS 系统设置 → 通知中允许 DeepSeek Harness，然后返回此页。 | Allow DeepSeek Harness in your browser's site settings or macOS System Settings → Notifications, then return to this page. | — | — | — | — | — | — |
| 请在目标主机终端完成登录，然后返回验证。 | Sign in from the target host terminal, then come back to verify. | — | — | — | — | — | — |
| 请在输入框中使用系统听写快捷键 | Use the system dictation shortcut in the input box | — | — | — | — | — | — |
| 请重试。 | Please try again. | — | — | — | — | — | — |
| 取消部署 | Cancel deployment | — | — | — | — | — | — |
| 取消全选 | Deselect all | — | — | — | — | — | — |
| 取消自动换行 | Disable line wrapping | — | — | — | — | — | — |
| 去连接器配置 | Go to connector settings | — | — | — | — | — | — |
| 全部 | All | — | — | — | — | — | — |
| 全部 (—) | All (—) | — | — | — | — | — | — |
| 全部 Token | All Tokens | — | — | — | — | — | — |
| 全部伙伴 | All partners | — | — | — | — | — | — |
| 全部取消暂存 | Unstage all | — | — | — | — | — | — |
| 全部已监听的企微会话 | All monitored WeCom chats | — | — | — | — | — | — |
| 全部暂存 | Stage all | — | — | — | — | — | — |
| 全部作用域 | All scopes | — | — | — | — | — | — |
| 全局：所有会话空闲 | Global: all sessions idle | — | — | — | — | — | — |
| 全选 | Select all | — | — | — | — | — | — |
| 权限上下文 | Permission context | — | — | — | — | — | — |
| 缺少 Secret | Missing Secret | — | — | — | — | — | — |
| 确认废弃 | Confirm deprecation | — | — | — | — | — | — |
| 确认拒绝 | Confirm rejection | — | — | — | — | — | — |
| 确认拉黑 | Confirm block | — | — | — | — | — | — |
| 确认批量拒绝 | Confirm bulk rejection | — | — | — | — | — | — |
| 确认强制删除 | Confirm force delete | — | — | — | — | — | — |
| 群里 | in a group | — | — | — | — | — | — |
| 群内 @ | @ in a group | — | — | — | — | — | — |
| 让伙伴访问 Gmail、Calendar 与 Drive，支持定时巡检或 Webhook | Let the partner access Gmail, Calendar, and Drive for scheduled checks or Webhook | — | — | — | — | — | — |
| 任何工作区 | Any workspace | — | — | — | — | — | — |
| 任务板还是空的。让伙伴「帮我盯着 …」，或者在上面加一个。 | The board is empty. Ask the partner to "keep an eye on …", or add one above. | — | — | — | — | — | — |
| 日常节奏 | Daily routines | — | — | — | — | — | — |
| 日常节奏（可选） | Daily routines (optional) | — | — | — | — | — | — |
| 日落琥珀 | Sunset amber | — | — | — | — | — | — |
| 如何呼叫 | How to call | — | — | — | — | — | — |
| 三 | Wed | — | — | — | — | — | — |
| 扫码配对 | Scan to pair | — | — | — | — | — | — |
| 筛选任务、伙伴或原因… | Filter tasks, partners, or reasons… | — | — | — | — | — | — |
| 筛选文件、提交信息、分支或哈希… | Filter files, commit messages, branches, or hashes… | — | — | — | — | — | — |
| 删除伙伴 | Delete partner | — | — | — | — | — | — |
| 删除未跟踪文件 | Delete untracked files | — | — | — | — | — | — |
| 删除中… | Deleting… | — | — | — | — | — | — |
| 上传服务 | Upload service | — | — | — | — | — | — |
| 尚未合入默认分支 | Not merged into the default branch | — | — | — | — | — | — |
| 尚未接入企微、GitHub、Webhook 或 MCP 应用。 | No WeCom, GitHub, Webhook, or MCP apps connected yet. | — | — | — | — | — | — |
| 尚未配置，填入 Token 保存后所有 Agent 会话即可直接使用 TAPD 工具 | Not configured yet; enter a Token and save to make TAPD tools available in all Agent sessions. | — | — | — | — | — | — |
| 尚未收到事件 | No events received yet | — | — | — | — | — | — |
| 尚未添加来源。可添加 Git 仓库或本地目录。 | No sources added yet. You can add a Git repo or a local directory. | — | — | — | — | — | — |
| 尚未同步 | Not synced yet | — | — | — | — | — | — |
| 尚未选择同步 Agent。 | No sync Agents selected yet. | — | — | — | — | — | — |
| 尚未允许通知 | Notifications not allowed yet | — | — | — | — | — | — |
| 少废话、结论先行、直击重点，适合审代码和排障 | No fluff, conclusions first, straight to the point; good for code reviews and troubleshooting | — | — | — | — | — | — |
| 设备码 | Device code | — | — | — | — | — | — |
| 设为默认伙伴 | Set as default partner | — | — | — | — | — | — |
| 设置 DeepSeek Harness 默认头像 | Set DeepSeek Harness default avatar | — | — | — | — | — | — |
| 设置分类 | Settings categories | — | — | — | — | — | — |
| 设置会话头像 | Set session avatar | — | — | — | — | — | — |
| 设置会话头像与背景 | Set session avatar and background | — | — | — | — | — | — |
| 设置尚未就绪，请稍后重试。 | Settings aren't ready yet, please try again later. | — | — | — | — | — | — |
| 深海湛蓝 | Deep ocean blue | — | — | — | — | — | — |
| 什么时候 | When | — | — | — | — | — | — |
| 审批提交失败 | Failed to submit approval | — | — | — | — | — | — |
| 生成背景 | Generate background | — | — | — | — | — | — |
| 生成二维码 | Generate QR code | — | — | — | — | — | — |
| 生成配对二维码 | Generate pairing QR code | — | — | — | — | — | — |
| 生成素材请先切换到此计算机上的会话。 | To generate assets, switch to a session on this computer first. | — | — | — | — | — | — |
| 生成头像背景 | Generate avatar background | — | — | — | — | — | — |
| 生成头像与背景 | Generate avatar and background | — | — | — | — | — | — |
| 生成专属本机回调地址与密钥，CI、脚本或外部服务调用即触发 | Generate a dedicated local callback URL and key, triggered by calls from CI, scripts, or external services | — | — | — | — | — | — |
| 失效 | Stale | — | — | — | — | — | — |
| 时间（cron：分 时 日 月 周） | Time (cron: minute hour day month weekday) | — | — | — | — | — | — |
| 时区 | Timezone | — | — | — | — | — | — |
| 使用 Kode 本机私有配置（仅保存在本机 0600 凭证文件中，不会同步外发） | Using Kode local private config (stored only in a 0600 credential file on this computer, never synced out) | — | — | — | — | — | — |
| 使用此主机 Kode 服务内置的默认规则。 | Uses the default rules built into this host's Kode service. | — | — | — | — | — | — |
| 使用已有 SSH 密钥自动部署 Kode 服务和 dsh；运行中的远端会话会受到保护。 | Use an existing SSH key to automatically deploy the Kode service and dsh; running remote sessions are protected. | — | — | — | — | — | — |
| 事件名（插件 id/事件） | Event name (plugin id/event) | — | — | — | — | — | — |
| 视图模式 | View mode | — | — | — | — | — | — |
| 是 | Yes | — | — | — | — | — | — |
| 是主目录 | Primary directory | — | — | — | — | — | — |
| 收到对方回复 | Reply received | — | — | — | — | — | — |
| 收到事件时让伙伴做什么（留空使用默认说明） | What the partner should do when an event arrives (leave blank to use the default instructions) | — | — | — | — | — | — |
| 收到消息 | Message received | — | — | — | — | — | — |
| 收到消息 · 已回复 | Message received · replied | — | — | — | — | — | — |
| 收到一条投递状态更新 | Received a delivery status update | — | — | — | — | — | — |
| 收到一条问题回复。 | Received a reply to a question. | — | — | — | — | — | — |
| 收到于 | Received at | — | — | — | — | — | — |
| 收起发消息 | Hide message form | — | — | — | — | — | — |
| 手动配对链接 | Manual pairing link | — | — | — | — | — | — |
| 手动添加成员 ID（不知道 ID 就让 TA 先 @ 一次机器人） | Add member ID manually (if you don't know the ID, have them @ the bot once first) | — | — | — | — | — | — |
| 受阻 | Blocked | — | — | — | — | — | — |
| 授权等待超时，请重新登录。 | Authorization timed out. Please sign in again. | — | — | — | — | — | — |
| 授权范围： | Authorization scopes: | — | — | — | — | — | — |
| 授权目标 | Authorization target | — | — | — | — | — | — |
| 授权中… | Authorizing… | — | — | — | — | — | — |
| 输出 | Output | — | — | — | — | — | — |
| 输入 chat_id（单聊 userid 或群 chat_id） | Enter chat_id (userid for direct chat, or group chat_id) | — | — | — | — | — | — |
| 输入要发送到企业微信的消息… | Enter a message to send to WeCom… | — | — | — | — | — | — |
| 树 | Tree | — | — | — | — | — | — |
| 刷新 Git 状态 | Refresh Git status | — | — | — | — | — | — |
| 刷新 TAPD 项目 | Refresh TAPD projects | — | — | — | — | — | — |
| 刷新企微会话 | Refresh WeCom chats | — | — | — | — | — | — |
| 刷新设备列表 | Refresh device list | — | — | — | — | — | — |
| 刷新设备状态 | Refresh device status | — | — | — | — | — | — |
| 说话示例 | Example phrasing | — | — | — | — | — | — |
| 说说你想要什么样的伙伴，对话会一步步帮你选好名字、形象、Agent、权限、技能和连接器。 | Describe the partner you want; the conversation will walk you through choosing a name, look, Agent, permissions, skills, and connectors. | — | — | — | — | — | — |
| 死胡同 | Dead end | — | — | — | — | — | — |
| 四 | Thu | — | — | — | — | — | — |
| 搜索 SkillHub | Search SkillHub | — | — | — | — | — | — |
| 搜索 Worktree | Search Worktree | — | — | — | — | — | — |
| 搜索、阅读并编辑 Notion 页面 | Search, read, and edit Notion pages | — | — | — | — | — | — |
| 搜索本地或远端分支… | Search local or remote branches… | — | — | — | — | — | — |
| 搜索会话 | Search sessions | — | — | — | — | — | — |
| 搜索技能，例如：代码审查、周报、调研 | Search skills, e.g. code review, weekly reports, research | — | — | — | — | — | — |
| 搜索看板 | Search board | — | — | — | — | — | — |
| 搜索客服对话、联系人与帮助中心文章 | Search support conversations, contacts, and help center articles | — | — | — | — | — | — |
| 搜索连接器与应用 | Search connectors and apps | — | — | — | — | — | — |
| 搜索企微、GitHub、Notion、Sentry、Webhook… | Search WeCom, GitHub, Notion, Sentry, Webhook… | — | — | — | — | — | — |
| 搜索起始分支 | Search base branch | — | — | — | — | — | — |
| 搜索未完成 | Search incomplete | — | — | — | — | — | — |
| 搜索项目、分支或路径… | Search projects, branches, or paths… | — | — | — | — | — | — |
| 搜索已入库记忆（关键词、模块、规范…） | Search stored memories (keywords, modules, conventions…) | — | — | — | — | — | — |
| 搜索中… | Searching… | — | — | — | — | — | — |
| 所选主机的接口不存在（HTTP 404），请更新或重新连接该主机的 Kode 服务。 | The selected host's API endpoint doesn't exist (HTTP 404); update or reconnect that host's Kode service. | — | — | — | — | — | — |
| 所有会话空闲 | All sessions idle | — | — | — | — | — | — |
| 所有项目的主目录均与默认分支保持一致 | All projects' primary directories match the default branch | — | — | — | — | — | — |
| 它的会话、伙伴空间里的文件和记忆都会保留。 | Its sessions, files in the partner's space, and memories are kept. | — | — | — | — | — | — |
| 腾讯内网（mcp-oa.tapd.woa.com / apiv2.tapd.woa.com） | Tencent intranet (mcp-oa.tapd.woa.com / apiv2.tapd.woa.com) | — | — | — | — | — | — |
| 提交 | Commit | — | — | — | — | — | — |
| 提交回答 | Submit answer | — | — | — | — | — | — |
| 替换视频 | Replace video | — | — | — | — | — | — |
| 添加 Agent | Add Agent | — | — | — | — | — | — |
| 添加关注 | Add watch | — | — | — | — | — | — |
| 添加连接器 | Add connector | — | — | — | — | — | — |
| 添加连接器与应用 | Add connectors and apps | — | — | — | — | — | — |
| 添加文件夹 | Add folder | — | — | — | — | — | — |
| 添加项目 | Add project | — | — | — | — | — | — |
| 填写手机可访问的地址 | Enter an address your phone can reach | — | — | — | — | — | — |
| 听写 | Dictation | — | — | — | — | — | — |
| 听写未完成，请检查麦克风权限或使用系统听写快捷键 | Dictation incomplete. Check microphone permissions or use the system dictation shortcut. | — | — | — | — | — | — |
| 停止听写 | Stop dictation | — | — | — | — | — | — |
| 通道与自定义连接器 | Channels and custom connectors | — | — | — | — | — | — |
| 通过 @提及、指派或标签把 Linear Issue 交给伙伴自动跟进 | Hand a Linear Issue to a partner for automatic follow-up via @mention, assignment, or label | — | — | — | — | — | — |
| 通过 SSH 更新并重启所选主机的服务。 | Update and restart the service on the selected host over SSH. | — | — | — | — | — | — |
| 通过 URL 接入任意官方或团队自建 MCP 服务器 | Connect any official or team-hosted MCP server via URL | — | — | — | — | — | — |
| 通信协议 | Communication protocol | — | — | — | — | — | — |
| 通知 | Notify | — | — | — | — | — | — |
| 通知格式未识别。 | Notification format not recognized. | — | — | — | — | — | — |
| 通知已被阻止 | Notifications blocked | — | — | — | — | — | — |
| 同步到 | Sync to | — | — | — | — | — | — |
| 同步到原对话 | Sync to original conversation | — | — | — | — | — | — |
| 同步服务地址 | Sync service address | — | — | — | — | — | — |
| 同步服务已连接 | Sync service connected | — | — | — | — | — | — |
| 同步目标 | Sync targets | — | — | — | — | — | — |
| 同步中 | Syncing | — | — | — | — | — | — |
| 同时把结论发到企业微信会话（chat_id，可选） | Also send the result to a WeCom chat (chat_id, optional) | — | — | — | — | — | — |
| 同时生成专属 Webhook 地址（配置到 TAPD 自动化助手后，工单变更可主动唤醒伙伴） | Also generate a dedicated Webhook URL (set it up in the TAPD automation assistant so ticket changes can wake the partner) | — | — | — | — | — | — |
| 头像 | Avatar | — | — | — | — | — | — |
| 头像名称 | Avatar name | — | — | — | — | — | — |
| 头像配套横幅 | Matching avatar banner | — | — | — | — | — | — |
| 投递结果待确认 | Delivery unconfirmed | — | — | — | — | — | — |
| 投递结果待确认，对方可能已收到 | Delivery unconfirmed; the recipient may have received it | — | — | — | — | — | — |
| 图片附件 | Image attachment | — | — | — | — | — | — |
| 图片预览 | Image preview | — | — | — | — | — | — |
| 团队里有人 @ 我 | Someone on the team @mentions me | — | — | — | — | — | — |
| 团队频道 | Team channel | — | — | — | — | — | — |
| 团队频道有新消息 | New message in a team channel | — | — | — | — | — | — |
| 团队请求有了答复 | Team request answered | — | — | — | — | — | — |
| 推荐伙伴模板 | Recommended partner templates | — | — | — | — | — | — |
| 退出 | Sign out | — | — | — | — | — | — |
| 退出 DSH 账号 | Sign out of DSH | — | — | — | — | — | — |
| 退出 Kode 账号 | Sign out of Kode account | — | — | — | — | — | — |
| 外观 | Appearance | — | — | — | — | — | — |
| 完成的任务和巡检会出现在这里 | Completed tasks and checks appear here | — | — | — | — | — | — |
| 完成登录 | Complete sign-in | — | — | — | — | — | — |
| 完成后把结论发到伙伴的主对话里 | Send the result to the partner's main conversation when done | — | — | — | — | — | — |
| 完全按你在下方填写的口吻习惯来说话 | Follows the tone and address preferences you enter below | — | — | — | — | — | — |
| 完全访问 | Full access | — | — | — | — | — | — |
| 完整 Patch | Full Patch | — | — | — | — | — | — |
| 未报告 | Not reported | — | — | — | — | — | — |
| 未分组 | Ungrouped | — | — | — | — | — | — |
| 未检测到 gh CLI；安装并登录 gh 后伙伴即可操作 GitHub，同时仍可监听本地 Git 变更或 Webhook。 | No gh CLI detected; install and sign in to gh so the partner can work with GitHub, while local Git changes and Webhook can still be watched. | — | — | — | — | — | — |
| 未连接 | Not connected | — | — | — | — | — | — |
| 未满足安全清理条件 | Safe cleanup conditions not met | — | — | — | — | — | — |
| 未启用 | Not enabled | — | — | — | — | — | — |
| 未启用同步 | Sync not enabled | — | — | — | — | — | — |
| 未送达：通信未成功 | Not delivered: communication failed | — | — | — | — | — | — |
| 未提交改动 | Uncommitted changes | — | — | — | — | — | — |
| 未选择 | Not selected | — | — | — | — | — | — |
| 未允许 | Not allowed | — | — | — | — | — | — |
| 未知项目操作。 | Unknown project operation. | — | — | — | — | — | — |
| 温和耐心 | Warm and patient | — | — | — | — | — | — |
| 文档与项目 | Docs and projects | — | — | — | — | — | — |
| 文件 | File | — | — | — | — | — | — |
| 文件变化 | File changes | — | — | — | — | — | — |
| 文件超过 4 MB 文本预览上限 | File exceeds the 4 MB text preview limit | — | — | — | — | — | — |
| 文件大小超限或内容已变更 | File size limit exceeded or content changed | — | — | — | — | — | — |
| 文件分块不完整 | File chunks incomplete | — | — | — | — | — | — |
| 文件附件 | File attachment | — | — | — | — | — | — |
| 文件隔离范围由 Agent 自身决定。 | File isolation scope is determined by the Agent itself. | — | — | — | — | — | — |
| 文件显示：目录树（点击切为列表） | Files shown: directory tree (click to switch to list) | — | — | — | — | — | — |
| 文件显示：平铺列表（点击切为目录树） | Files shown: flat list (click to switch to directory tree) | — | — | — | — | — | — |
| 问题回复 | Question reply | — | — | — | — | — | — |
| 问题回复格式未识别。 | Question reply format not recognized. | — | — | — | — | — | — |
| 我处理好了，让伙伴继续 | I've handled it, let the partner continue | — | — | — | — | — | — |
| 我的伙伴 | My partners | — | — | — | — | — | — |
| 我已完成授权 | I've completed authorization | — | — | — | — | — | — |
| 无背景 | No background | — | — | — | — | — | — |
| 无法保存背景视频。 | Could not save the background video. | — | — | — | — | — | — |
| 无法创建 worktree。 | Could not create worktree. | — | — | — | — | — | — |
| 无法打开此会话链接。 | Could not open this session link. | — | — | — | — | — | — |
| 无法打开浏览器？使用目标主机终端 | Can't open the browser? Use the target host terminal | — | — | — | — | — | — |
| 无法打开授权页面，请复制链接后在浏览器中打开。 | Could not open the authorization page. Copy the link and open it in a browser. | — | — | — | — | — | — |
| 无法打开通知设置，请手动前往系统设置。 | Could not open notification settings. Go to system settings manually. | — | — | — | — | — | — |
| 无法读取版本 | Could not read version | — | — | — | — | — | — |
| 无法读取设置，请重试。 | Could not read settings. Please try again. | — | — | — | — | — | — |
| 无法读取授权进度。 | Could not read authorization progress. | — | — | — | — | — | — |
| 无法读取提交详情 | Could not read commit details | — | — | — | — | — | — |
| 无法读取原生会话，请重试。 | Could not read native sessions. Please try again. | — | — | — | — | — | — |
| 无法恢复服务，请重试。 | Could not restore the service. Please try again. | — | — | — | — | — | — |
| 无法加载差异 | Could not load diff | — | — | — | — | — | — |
| 无法加载此文件，请检查文件路径和格式。 | Could not load this file. Check the file path and format. | — | — | — | — | — | — |
| 无法检查更新 | Could not check for updates | — | — | — | — | — | — |
| 无法连接主机，会话未清空，请重试。 | Could not connect to the host; the session was not cleared. Please try again. | — | — | — | — | — | — |
| 无法连接主机，请重试。 | Could not connect to the host. Please try again. | — | — | — | — | — | — |
| 无法连接主机。 | Could not connect to the host. | — | — | — | — | — | — |
| 无法取消授权任务。 | Could not cancel the authorization task. | — | — | — | — | — | — |
| 无法确认登录状态。 | Could not confirm sign-in status. | — | — | — | — | — | — |
| 无提交 | No commits | — | — | — | — | — | — |
| 无未合入提交且工作区干净，可安全移除 | No unmerged commits, clean workspace, safe to remove | — | — | — | — | — | — |
| 五 | Fri | — | — | — | — | — | — |
| 息屏后继续运行 | Keep running when the display sleeps | — | — | — | — | — | — |
| 系统管理 | System-managed | — | — | — | — | — | — |
| 系统默认 | System default | — | — | — | — | — | — |
| 系统提醒 | System reminder | — | — | — | — | — | — |
| 下次开始新对话 | Start a new conversation next time | — | — | — | — | — | — |
| 下载原图 | Download original image | — | — | — | — | — | — |
| 先起草，我确认后再发 | Draft first, send after I confirm | — | — | — | — | — | — |
| 显示 Token 刘海 | Show Token notch | — | — | — | — | — | — |
| 显示在头像卡和侧栏，例如：逐条审 PR，指出风险 | Shown on the avatar card and sidebar, e.g. review PRs one by one and flag risks | — | — | — | — | — | — |
| 限定频道名（可选，留空表示所有频道） | Limit to channel name (optional, leave blank for all channels) | — | — | — | — | — | — |
| 详情 | Details | — | — | — | — | — | — |
| 想改哪里直接告诉我。 | Tell me what you'd like to change. | — | — | — | — | — | — |
| 向用户提出了问题 | Asked the user a question | — | — | — | — | — | — |
| 项目 | Project | — | — | — | — | — | — |
| 项目 ID（workspace_id，可选） | Project ID (workspace_id, optional) | — | — | — | — | — | — |
| 项目规则 | Project rules | — | — | — | — | — | — |
| 项目名称 | Project name | — | — | — | — | — | — |
| 项目名称（可选） | Project name (optional) | — | — | — | — | — | — |
| 项目名称备注（可选） | Project name note (optional) | — | — | — | — | — | — |
| 项目排序只能在同一主机内调整。 | Projects can only be reordered within the same host. | — | — | — | — | — | — |
| 像坐旁边的资深搭档，自然平实、说人话、有事直说 | Like a senior teammate sitting next to you: natural, plain-spoken, and direct | — | — | — | — | — | — |
| 消息接收方式 | Message receive mode | — | — | — | — | — | — |
| 消息类型 | Message type | — | — | — | — | — | — |
| 消息内容 | Message content | — | — | — | — | — | — |
| 消息已通过 wecom-cli 发送 | Message sent via wecom-cli | — | — | — | — | — | — |
| 销售与客服 | Sales and support | — | — | — | — | — | — |
| 协作模式 | Collaboration mode | — | — | — | — | — | — |
| 协作助手 | Collaboration assistant | — | — | — | — | — | — |
| 写作 | Writing | — | — | — | — | — | — |
| 新 | New | — | — | — | — | — | — |
| 新分支名称（可选） | New branch name (optional) | — | — | — | — | — | — |
| 新建 | New | — | — | — | — | — | — |
| 新建 worktree | New worktree | — | — | — | — | — | — |
| 新建会话后可切换 Agent | Switch Agent after creating a new session | — | — | — | — | — | — |
| 新任务 | New task | — | — | — | — | — | — |
| 新增 | Added | — | — | — | — | — | — |
| 新增、整理并完成待办任务 | Add, organize, and complete to-do tasks | — | — | — | — | — | — |
| 新增看板任务 | Add board task | — | — | — | — | — | — |
| 修改仅用于新会话。 | Changes apply only to new sessions. | — | — | — | — | — | — |
| 修改了文件 | Modified files | — | — | — | — | — | — |
| 修改连接 | Edit connection | — | — | — | — | — | — |
| 修改未完成 | Edit incomplete | — | — | — | — | — | — |
| 修改文件 | Edit file | — | — | — | — | — | — |
| 需更新服务 | Service update needed | — | — | — | — | — | — |
| 需要我处理或失败时通知 | Notify when I need to act or on failure | — | — | — | — | — | — |
| 需要主机所有者权限才能移除。 | Host owner permission is required to remove this. | — | — | — | — | — | — |
| 选一个带背景的头像，或在下方挑选主题背景 | Pick an avatar with a background, or choose a theme background below | — | — | — | — | — | — |
| 选择 Agent | Select Agent | — | — | — | — | — | — |
| 选择关联的 TAPD 项目 | Select linked TAPD project | — | — | — | — | — | — |
| 选择模式 | Select mode | — | — | — | — | — | — |
| 选择模型 | Select model | — | — | — | — | — | — |
| 选择起始分支 | Select starting branch | — | — | — | — | — | — |
| 选择主机 | Select host | — | — | — | — | — | — |
| 验证码已发送到邮箱，请查收。 | Verification code sent to your email. Please check. | — | — | — | — | — | — |
| 一 | Mon | — | — | — | — | — | — |
| 一次性 | One-time | — | — | — | — | — | — |
| 一次性授权码 | One-time authorization code | — | — | — | — | — | — |
| 一句话定位（可选） | One-line description (optional) | — | — | — | — | — | — |
| 一句话简介 | One-line bio | — | — | — | — | — | — |
| 移除工作树失败。 | Failed to remove the worktree. | — | — | — | — | — | — |
| 移除监听 | Remove watch | — | — | — | — | — | — |
| 移除主机 | Remove host | — | — | — | — | — | — |
| 移回原来的项目 | Move back to original project | — | — | — | — | — | — |
| 已 | Already | — | — | — | — | — | — |
| 已安装 | Installed | — | — | — | — | — | — |
| 已安装并完成同步 | Installed and synced | — | — | — | — | — | — |
| 已绑定 PalmX 登录方式。 | PalmX sign-in method linked. | — | — | — | — | — | — |
| 已保存 TAPD 配置 | TAPD settings saved | — | — | — | — | — | — |
| 已保存，留空则不修改 | Saved, leave blank to keep unchanged | — | — | — | — | — | — |
| 已保存企业微信机器人配置 | WeCom bot settings saved | — | — | — | — | — | — |
| 已保存在本机，留空则不修改 | Saved locally; leave blank to keep unchanged | — | — | — | — | — | — |
| 已编辑并批准入库 | Edited, approved and stored | — | — | — | — | — | — |
| 已变更的技能目录 | Changed skill directories | — | — | — | — | — | — |
| 已查询网页 | Queried web pages | — | — | — | — | — | — |
| 已处理 | Handled | — | — | — | — | — | — |
| 已创建 · 打开对话 | Created · Open chat | — | — | — | — | — | — |
| 已创建 · 打开伙伴 | Created · Open partner | — | — | — | — | — | — |
| 已到达目标节点 | Reached target node | — | — | — | — | — | — |
| 已登录 Kode 账号。 | Signed in to your Kode account. | — | — | — | — | — | — |
| 已调用工具 | Called tools | — | — | — | — | — | — |
| 已订阅 | Subscribed | — | — | — | — | — | — |
| 已读取 | Read | — | — | — | — | — | — |
| 已读取文件 | Read files | — | — | — | — | — | — |
| 已发送 | Sent | — | — | — | — | — | — |
| 已返回 | Returned | — | — | — | — | — | — |
| 已访问网页 | Visited web pages | — | — | — | — | — | — |
| 已废弃该条记忆 | Memory deprecated | — | — | — | — | — | — |
| 已更新 | Updated | — | — | — | — | — | — |
| 已更新计划 | Updated plan | — | — | — | — | — | — |
| 已过期 | Expired | — | — | — | — | — | — |
| 已合入 · Squash | Merged · Squash | — | — | — | — | — | — |
| 已合入基线分支，待同步回主目录 | Merged into the base branch, waiting to sync back to the primary checkout | — | — | — | — | — | — |
| 已合入默认分支并同步，可安全移除 | Merged into the default branch and synced, safe to remove | — | — | — | — | — | — |
| 已合入默认分支并同步到主目录 | Merged into the default branch and synced to the primary checkout | — | — | — | — | — | — |
| 已合入远端（不自动合回主目录） | Merged to remote (not automatically merged back to the primary checkout) | — | — | — | — | — | — |
| 已回复对方 | Replied | — | — | — | — | — | — |
| 已记录的输出 | Recorded output | — | — | — | — | — | — |
| 已加载的会话中没有匹配项。 | No matches in the loaded sessions. | — | — | — | — | — | — |
| 已交给目标会话 | Handed to target session | — | — | — | — | — | — |
| 已接入 | Connected | — | — | — | — | — | — |
| 已解绑 PalmX。 | PalmX unlinked. | — | — | — | — | — | — |
| 已就绪 · 本机配置 | Ready · Local config | — | — | — | — | — | — |
| 已就绪 · 自动识别 | Ready · Auto-detected | — | — | — | — | — | — |
| 已拒绝 | Rejected | — | — | — | — | — | — |
| 已拒绝并归档 | Rejected and archived | — | — | — | — | — | — |
| 已拉黑并归档 | Blocked and archived | — | — | — | — | — | — |
| 已配置，留空则不修改 | Configured, leave blank to keep unchanged | — | — | — | — | — | — |
| 已批准并入库 | Approved and stored | — | — | — | — | — | — |
| 已启用 | Enabled | — | — | — | — | — | — |
| 已启用 Kode 账号同步。 | Kode account sync enabled. | — | — | — | — | — | — |
| 已清除 Kode 自存凭证 | Cleared credentials stored by Kode | — | — | — | — | — | — |
| 已取消 | Cancelled | — | — | — | — | — | — |
| 已取消本次操作。 | Cancelled this operation. | — | — | — | — | — | — |
| 已入队 | Queued | — | — | — | — | — | — |
| 已入库 (—) | Stored (—) | — | — | — | — | — | — |
| 已入库记忆 | Stored memories | — | — | — | — | — | — |
| 已扫码，请在手机上确认绑定 | Scanned, confirm the link on your phone | — | — | — | — | — | — |
| 已扫码，请在手机上确认登录 | Scanned, confirm sign-in on your phone | — | — | — | — | — | — |
| 已删除 | Deleted | — | — | — | — | — | — |
| 已删除的关注 | Deleted watch | — | — | — | — | — | — |
| 已生成新密钥，请同步更新调用方。 | New key generated. Update the caller accordingly. | — | — | — | — | — | — |
| 已是最新版本 | Up to date | — | — | — | — | — | — |
| 已收到回复 | Reply received | — | — | — | — | — | — |
| 已授权 | Authorized | — | — | — | — | — | — |
| 已搜索 | Searched | — | — | — | — | — | — |
| 已搜索代码 | Searched code | — | — | — | — | — | — |
| 已搜索网页 | Searched the web | — | — | — | — | — | — |
| 已停用 | Disabled | — | — | — | — | — | — |
| 已停止 | Stopped | — | — | — | — | — | — |
| 已同步，下次启动会话时加载 | Synced, loads the next time a session starts | — | — | — | — | — | — |
| 已完成分析 | Analysis complete | — | — | — | — | — | — |
| 已协调 Subagent | Coordinated Subagent | — | — | — | — | — | — |
| 已写入文件 | Wrote files | — | — | — | — | — | — |
| 已移除连接器。 | Connector removed. | — | — | — | — | — | — |
| 已应用头像与背景 | Avatar and background applied | — | — | — | — | — | — |
| 已有服务的访问链接（可选） | Existing service access URL (optional) | — | — | — | — | — | — |
| 已有会话不受影响。 | Existing sessions are unaffected. | — | — | — | — | — | — |
| 已允许 | Allowed | — | — | — | — | — | — |
| 已允许通知 | Notifications allowed | — | — | — | — | — | — |
| 已在手机端拒绝登录请求。 | Sign-in request rejected on your phone. | — | — | — | — | — | — |
| 已自动识别本机凭证，留空直接复用；填写可覆盖 | Local credentials auto-detected; leave blank to reuse, or enter a value to override | — | — | — | — | — | — |
| 已阻止 | Blocked | — | — | — | — | — | — |
| 以 aib 开头 | Starts with aib | — | — | — | — | — | — |
| 意见（可选），例如：先做第 2 步 | Comment (optional), e.g. Do step 2 first | — | — | — | — | — | — |
| 应用上下文 | App context | — | — | — | — | — | — |
| 应用中… | Applying… | — | — | — | — | — | — |
| 樱花暮粉 | Sakura Dusk | — | — | — | — | — | — |
| 硬规则 | Hard rule | — | — | — | — | — | — |
| 用 Kode 手机 App 扫码，并在手机上完成掌纹验证 | Scan with the Kode mobile app and complete palm verification on your phone | — | — | — | — | — | — |
| 用 PalmX 扫码登录，无需验证码 | Sign in with a PalmX QR code, no verification code needed | — | — | — | — | — | — |
| 用 PalmX 扫码确认登录 | Scan with PalmX to confirm sign-in | — | — | — | — | — | — |
| 用 PalmX 扫码完成绑定 | Scan with PalmX to complete linking | — | — | — | — | — | — |
| 用量受限 | Usage limited | — | — | — | — | — | — |
| 用量已达上限 | Usage limit reached | — | — | — | — | — | — |
| 用其他 Agent 继续 | Continue with another Agent | — | — | — | — | — | — |
| 用途说明（可选） | Usage notes (optional) | — | — | — | — | — | — |
| 用已登录的手机 App 扫码，掌纹验证后此电脑自动登录 | Scan with the signed-in mobile app, and this computer signs in automatically after palm verification | — | — | — | — | — | — |
| 用于项目发版建版本或无 MCP 环境 | Used for release versions or environments without MCP | — | — | — | — | — | — |
| 幽林翡翠 | Forest Jade | — | — | — | — | — | — |
| 由 Kode GUI 持有的会话 | Session owned by Kode GUI | — | — | — | — | — | — |
| 由 macOS 系统设置管理 | Managed by macOS system settings | — | — | — | — | — | — |
| 由安装工具管理 | Managed by an installer tool | — | — | — | — | — | — |
| 由人工废弃 | Deprecated manually | — | — | — | — | — | — |
| 邮件与会议 | Mail and meetings | — | — | — | — | — | — |
| 游离分支 | Detached branch | — | — | — | — | — | — |
| 友好细腻、有同理心，循序渐进拆解，但不带客服腔 | Warm, thoughtful, and empathetic; breaks things down step by step without sounding like customer support | — | — | — | — | — | — |
| 有改动 | Has changes | — | — | — | — | — | — |
| 有名字、角色、连接器和专属看板的长期助手。悬停或点头像看资料，配好后会立刻向你打招呼。 | A long-term assistant with a name, role, connectors, and its own board. Hover over or click the avatar for its profile; once set up, it greets you right away. | — | — | — | — | — | — |
| 有未保存的修改 | Unsaved changes | — | — | — | — | — | — |
| 有未保存的修改，确定离开？ | You have unsaved changes. Leave anyway? | — | — | — | — | — | — |
| 有未提交改动 | Uncommitted changes | — | — | — | — | — | — |
| 有未推送的提交 | Unpushed commits | — | — | — | — | — | — |
| 有新回复 | New reply | — | — | — | — | — | — |
| 有已合入分支待同步回主目录 | Merged branches waiting to sync back to the primary checkout | — | — | — | — | — | — |
| 与浏览器核对 | Verify in browser | — | — | — | — | — | — |
| 语气风格 | Tone | — | — | — | — | — | — |
| 语气风格与角色说明 | Tone and role description | — | — | — | — | — | — |
| 语音输入 | Voice input | — | — | — | — | — | — |
| 预接渠道连接器（可选，创建后可在「连接器」里添加 19+ MCP 应用与细调） | Pre-connect channel connectors (optional; add and fine-tune 19+ MCP apps in Connectors after creation) | — | — | — | — | — | — |
| 预览数据不是有效的 JSON，请让对话重新输出伙伴预览卡。 | Preview data is not valid JSON. Ask the conversation to output the partner preview card again. | — | — | — | — | — | — |
| 预览数据不完整，请让对话重新输出伙伴预览卡。 | Preview data is incomplete. Ask the conversation to output the partner preview card again. | — | — | — | — | — | — |
| 预算耗尽 | Budget exhausted | — | — | — | — | — | — |
| 原群的 CLI 群发 chat_id | Original group's CLI broadcast chat_id | — | — | — | — | — | — |
| 原生插件安装失败，可重新更新并同步 | Native plugin install failed; you can update and sync again | — | — | — | — | — | — |
| 原生插件同步失败 | Native plugin sync failed | — | — | — | — | — | — |
| 原生设置 | Native settings | — | — | — | — | — | — |
| 源文件夹 | Source folder | — | — | — | — | — | — |
| 远程 Git | Remote Git | — | — | — | — | — | — |
| 阅读企业微信消息，必要时调用 wecom_messages_list 补充上下文、用 wecom_message_send 回复对方，并把结论整理汇报给我。 | Read WeCom messages, call wecom_messages_list for context when needed, reply with wecom_message_send, and report the results to me. | — | — | — | — | — | — |
| 允许编辑工作区 | Allow workspace edits | — | — | — | — | — | — |
| 允许成员 | Allowed members | — | — | — | — | — | — |
| 允许此操作？ | Allow this action? | — | — | — | — | — | — |
| 允许发指令的成员 ID（长连接） | Member IDs allowed to send commands (long connection) | — | — | — | — | — | — |
| 允许后，后台会话完成或等待操作时会提醒你。 | Once allowed, you'll be notified when a background session completes or is awaiting action. | — | — | — | — | — | — |
| 允许呼叫的成员 ID（逗号分隔，第一位是管理员；也可以在连接器卡片上增删） | Member IDs allowed to call (comma-separated, first is the admin; you can also add or remove them on the connector card) | — | — | — | — | — | — |
| 允许呼叫的成员 ID（可选，逗号分隔，第一位是管理员） | Member IDs allowed to call (optional, comma-separated, first is the admin) | — | — | — | — | — | — |
| 允许通知 | Allow notifications | — | — | — | — | — | — |
| 运行 Agent | Run Agent | — | — | — | — | — | — |
| 运行方式 | Run mode | — | — | — | — | — | — |
| 运行时的权限（不超过伙伴的上限） | Run permission (up to the partner's ceiling) | — | — | — | — | — | — |
| 运行一次 | Run once | — | — | — | — | — | — |
| 在 Agent 设置中用 KODE_SKILLS_DIR 指定 CLI 读取技能的绝对路径。 | In Agent settings, use KODE_SKILLS_DIR to set the absolute path the CLI reads skills from. | — | — | — | — | — | — |
| 在 Discord 频道、子区与私信中触发伙伴并同步回复 | Trigger partners in Discord channels, threads, and DMs, and sync replies | — | — | — | — | — | — |
| 在 Kode 窗口登录 | Sign in from the Kode window | — | — | — | — | — | — |
| 在 Kode 团队频道被 @ 提及或监听指定频道新消息 | Get @mentioned in Kode team channels or watch specific channels for new messages | — | — | — | — | — | — |
| 在 Slack 频道和私信里呼叫伙伴，通过专属 Webhook 接收事件 | Call partners in Slack channels and DMs, and receive events through a dedicated Webhook | — | — | — | — | — | — |
| 在 worktree 中新建会话 | Create session in worktree | — | — | — | — | — | — |
| 在此电脑上添加文件夹 | Add folder on this computer | — | — | — | — | — | — |
| 在对话里显示背景（所有会话共用这个开关） | Show background in chat (this toggle applies to all sessions) | — | — | — | — | — | — |
| 在目标主机终端登录 | Sign in from the target host terminal | — | — | — | — | — | — |
| 在其他电脑登录同一账号后可在此切换 | Sign in to the same account on another computer to switch here | — | — | — | — | — | — |
| 在线 | Online | — | — | — | — | — | — |
| 在线待机 | Online standby | — | — | — | — | — | — |
| 在新 worktree 中创建会话 | Create session in a new worktree | — | — | — | — | — | — |
| 在新建会话时点击项目选择器旁的「+ 新建 worktree」，即可创建隔离的并行开发分支目录。 | When creating a session, click "+ New worktree" next to the project picker to create an isolated directory for a parallel development branch. | — | — | — | — | — | — |
| 暂存的更改 | Staged changes | — | — | — | — | — | — |
| 暂存区 | Staged | — | — | — | — | — | — |
| 暂时无法检查 Agent 版本。 | Can't check the Agent version right now. | — | — | — | — | — | — |
| 暂时无法同步全部原生历史，已打开现有会话。 | Can't sync all native history right now; opened the existing session. | — | — | — | — | — | — |
| 暂时无法同步原生历史，已打开本地记录。 | Can't sync native history right now; opened the local record. | — | — | — | — | — | — |
| 暂停 | Pause | — | — | — | — | — | — |
| 暂未收到新消息 | No new messages yet | — | — | — | — | — | — |
| 暂无待审批的记忆提议 | No memory proposals awaiting review | — | — | — | — | — | — |
| 暂无可交接的 Agent | No Agent available for handoff | — | — | — | — | — | — |
| 暂无可显示的文本差异。 | No text differences to show. | — | — | — | — | — | — |
| 暂无可用模型 | No models available | — | — | — | — | — | — |
| 暂无排期或等待中的任务 | No scheduled or waiting tasks | — | — | — | — | — | — |
| 暂无匹配的提交记录 | No matching commits | — | — | — | — | — | — |
| 暂无需要你确认或回复的事 | Nothing needs your confirmation or reply | — | — | — | — | — | — |
| 暂无已暂存的文件 | No staged files | — | — | — | — | — | — |
| 粘贴 TAPD 个人访问令牌（Personal Access Token） | Paste TAPD Personal Access Token | — | — | — | — | — | — |
| 粘贴 TAPD Personal Access Token | Paste TAPD Personal Access Token | — | — | — | — | — | — |
| 粘贴授权页面显示的一次性码 | Paste the one-time code shown on the authorization page | — | — | — | — | — | — |
| 长连接 Secret（仅保存在本机） | Long connection Secret (stored only on this computer) | — | — | — | — | — | — |
| 长连接 Secret（只保存在本机） | Long connection Secret (only stored locally) | — | — | — | — | — | — |
| 掌纹接力 | Palm relay | — | — | — | — | — | — |
| 账号同步 | Account sync | — | — | — | — | — | — |
| 账号与设备 | Account & devices | — | — | — | — | — | — |
| 账号与设备设置… | Account and device settings… | — | — | — | — | — | — |
| 账号中继 | Account relay | — | — | — | — | — | — |
| 账号中继地址 | Account relay address | — | — | — | — | — | — |
| 这段时间里伙伴的提醒先攒着，结束后合成一条发给你。定时任务照常运行。 | During this window, partner notifications are held and sent to you as one message when it ends. Scheduled tasks still run as usual. | — | — | — | — | — | — |
| 这个头像没有配套背景，可选下方主题或让 AI 生成 | This avatar has no matching background; choose a theme below or let AI generate one | — | — | — | — | — | — |
| 这台电脑 | This computer | — | — | — | — | — | — |
| 这台电脑的 ~/.claude、~/.agents、~/.codex 等 skills 目录里没有找到技能。 | No skills found in ~/.claude, ~/.agents, ~/.codex, or other skills directories on this computer. | — | — | — | — | — | — |
| 这台电脑的 dsh 里还没有可用的 Agent | No Agent is available in dsh on this computer | — | — | — | — | — | — |
| 这台电脑的 dsh 里还没有可用的 Agent。 | No Agent is available in dsh on this computer. | — | — | — | — | — | — |
| 正在保存… | Saving… | — | — | — | — | — | — |
| 正在编辑文件 | Editing files | — | — | — | — | — | — |
| 正在查看 | Viewing | — | — | — | — | — | — |
| 正在处理关注的事 | Working on watched items | — | — | — | — | — | — |
| 正在等待服务重新启动… | Waiting for the service to restart… | — | — | — | — | — | — |
| 正在等待目标主机确认登录… | Waiting for the target host to confirm sign-in… | — | — | — | — | — | — |
| 正在等待目标主机响应，请稍候。 | Waiting for the target host to respond. Please wait. | — | — | — | — | — | — |
| 正在调用工具 | Calling tools | — | — | — | — | — | — |
| 正在读取 | Reading | — | — | — | — | — | — |
| 正在读取 Agent 和来源 | Loading Agent and sources | — | — | — | — | — | — |
| 正在读取 Agent 会话… | Loading Agent sessions… | — | — | — | — | — | — |
| 正在读取 Agent… | Loading Agent… | — | — | — | — | — | — |
| 正在读取 Git 工作位置 | Loading Git working location | — | — | — | — | — | — |
| 正在读取 Kode 账号 | Loading Kode account | — | — | — | — | — | — |
| 正在读取 SkillHub | Loading SkillHub | — | — | — | — | — | — |
| 正在读取 SSH 主机 | Loading SSH hosts | — | — | — | — | — | — |
| 正在读取 Worktree 配置 | Loading Worktree settings | — | — | — | — | — | — |
| 正在读取 Worktree… | Loading Worktree… | — | — | — | — | — | — |
| 正在读取版本… | Loading version… | — | — | — | — | — | — |
| 正在读取此 Agent 的模型… | Loading models for this Agent… | — | — | — | — | — | — |
| 正在读取待审批记忆 | Loading memory proposals awaiting review | — | — | — | — | — | — |
| 正在读取当前会话的头像 | Loading current session avatar | — | — | — | — | — | — |
| 正在读取电源设置 | Loading power settings | — | — | — | — | — | — |
| 正在读取分支… | Loading branches… | — | — | — | — | — | — |
| 正在读取各项目的 Git Worktree… | Loading Git Worktrees for each project… | — | — | — | — | — | — |
| 正在读取工作区会话 | Loading workspace sessions | — | — | — | — | — | — |
| 正在读取关注… | Loading watches… | — | — | — | — | — | — |
| 正在读取会话配置 | Loading session settings | — | — | — | — | — | — |
| 正在读取会话身份 | Loading session identity | — | — | — | — | — | — |
| 正在读取伙伴 | Loading partner | — | — | — | — | — | — |
| 正在读取集成配置 | Loading integration settings | — | — | — | — | — | — |
| 正在读取看板 | Loading board | — | — | — | — | — | — |
| 正在读取目标主机上的 CLI 与登录状态… | Loading CLI and sign-in status on the target host… | — | — | — | — | — | — |
| 正在读取任务… | Loading tasks… | — | — | — | — | — | — |
| 正在读取手机与同步配置 | Loading mobile and sync settings | — | — | — | — | — | — |
| 正在读取提交文件… | Loading commit files… | — | — | — | — | — | — |
| 正在读取文件 | Reading files | — | — | — | — | — | — |
| 正在读取已入库记忆 | Loading stored memories | — | — | — | — | — | — |
| 正在读取远端设备会话… | Loading remote device sessions… | — | — | — | — | — | — |
| 正在读取账号下的设备 | Loading devices on the account | — | — | — | — | — | — |
| 正在读取这台电脑的技能 | Loading skills on this computer | — | — | — | — | — | — |
| 正在读取主机… | Loading hosts… | — | — | — | — | — | — |
| 正在返回 Kode… | Returning to Kode… | — | — | — | — | — | — |
| 正在更新，Cursor 需下载完整安装包，可能需要几分钟… | Updating, Cursor needs to download the full installer, which may take a few minutes… | — | — | — | — | — | — |
| 正在更新… | Updating… | — | — | — | — | — | — |
| 正在更新部署… | Updating deployment… | — | — | — | — | — | — |
| 正在更新技能列表 | Updating skill list | — | — | — | — | — | — |
| 正在唤醒伙伴向你打招呼… | Waking the partner to greet you… | — | — | — | — | — | — |
| 正在加载 Agent… | Loading Agent… | — | — | — | — | — | — |
| 正在加载 Diff… | Loading Diff… | — | — | — | — | — | — |
| 正在加载更多提交… | Loading more commits… | — | — | — | — | — | — |
| 正在加载看板 | Loading board | — | — | — | — | — | — |
| 正在加载企微会话… | Loading WeCom sessions… | — | — | — | — | — | — |
| 正在加载项目… | Loading projects… | — | — | — | — | — | — |
| 正在检查 Git 仓库… | Checking Git repository… | — | — | — | — | — | — |
| 正在检查登录状态… | Checking sign-in status… | — | — | — | — | — | — |
| 正在检查服务状态… | Checking service status… | — | — | — | — | — | — |
| 正在检查更新… | Checking for updates… | — | — | — | — | — | — |
| 正在交接… | Handing off… | — | — | — | — | — | — |
| 正在拉取 TAPD 项目… | Fetching TAPD projects… | — | — | — | — | — | — |
| 正在拉取企微会话… | Fetching WeCom sessions… | — | — | — | — | — | — |
| 正在连接并读取 Agent 配置 | Connecting and loading Agent settings | — | — | — | — | — | — |
| 正在连接通知服务… | Connecting to the notification service… | — | — | — | — | — | — |
| 正在目标主机安装 CLI… | Installing CLI on the target host… | — | — | — | — | — | — |
| 正在清理… | Cleaning up… | — | — | — | — | — | — |
| 正在扫描 Git Worktree 状态… | Scanning Git Worktree status… | — | — | — | — | — | — |
| 正在生成… | Generating… | — | — | — | — | — | — |
| 正在生成伙伴预览… | Generating partner preview… | — | — | — | — | — | — |
| 正在思考… | Thinking… | — | — | — | — | — | — |
| 正在搜索 | Searching | — | — | — | — | — | — |
| 正在搜索代码 | Searching code | — | — | — | — | — | — |
| 正在搜索网页 | Searching the web | — | — | — | — | — | — |
| 正在退出… | Signing out… | — | — | — | — | — | — |
| 正在协调 Subagent | Coordinating Subagent | — | — | — | — | — | — |
| 正在写入文件 | Writing files | — | — | — | — | — | — |
| 正在运行 Subagent | Running Subagent | — | — | — | — | — | — |
| 正在运行命令 | Running commands | — | — | — | — | — | — |
| 正在重启… | Restarting… | — | — | — | — | — | — |
| 正在准备… | Preparing… | — | — | — | — | — | — |
| 正在准备部署… | Preparing deployment… | — | — | — | — | — | — |
| 执行 SQL 并管理 Postgres 分支 | Run SQL and manage Postgres branches | — | — | — | — | — | — |
| 执行了命令 | Ran a command | — | — | — | — | — | — |
| 执行命令 | Run command | — | — | — | — | — | — |
| 执行异常 | Execution error | — | — | — | — | — | — |
| 执行主机已切换，请返回此计算机后重试。 | Execution host changed. Return to this computer and try again. | — | — | — | — | — | — |
| 执行主机已切换，请在目标主机重新选择项目。 | Execution host changed. Select the project again on the target host. | — | — | — | — | — | — |
| 执行主机已切换，新会话保留在原主机。 | Execution host changed. The new session stayed on the original host. | — | — | — | — | — | — |
| 执行主机已切换，新建素材会话已保留在此计算机。 | Execution host changed. The new asset session stayed on this computer. | — | — | — | — | — | — |
| 直接发送 | Send directly | — | — | — | — | — | — |
| 直接使用 | Use directly | — | — | — | — | — | — |
| 只读，给出结论 | Read-only, give conclusions | — | — | — | — | — | — |
| 只读分析（推荐） | Read-only analysis (recommended) | — | — | — | — | — | — |
| 只看这个分支（可选） | Only this branch (optional) | — | — | — | — | — | — |
| 只看这个频道（可选） | Only this channel (optional) | — | — | — | — | — | — |
| 只看这个企微会话 chat_id（可选，留空监听全部已配置会话） | Only this WeCom chat_id (optional, leave blank to watch all configured sessions) | — | — | — | — | — | — |
| 只看这些文件（可选） | Only these files (optional) | — | — | — | — | — | — |
| 只生成背景与横幅 | Generate background and banner only | — | — | — | — | — | — |
| 只做计划 | Plan only | — | — | — | — | — | — |
| 指派给伙伴 | Assign to partner | — | — | — | — | — | — |
| 智能机器人 Markdown | Smart Bot Markdown | — | — | — | — | — | — |
| 智能机器人长连接（单聊 / 群内 @） | Smart Bot long connection (DMs / @ in groups) | — | — | — | — | — | — |
| 置信度（0.0 ~ 1.0） | Confidence (0.0 ~ 1.0) | — | — | — | — | — | — |
| 中断并重启 | Interrupt and restart | — | — | — | — | — | — |
| 重命名 | Rename | — | — | — | — | — | — |
| 重命名失败，请重试。 | Rename failed, please try again. | — | — | — | — | — | — |
| 重命名头像 | Rename avatar | — | — | — | — | — | — |
| 重命名头像文件夹 | Rename avatar folder | — | — | — | — | — | — |
| 重启服务 | Restart service | — | — | — | — | — | — |
| 重启服务？ | Restart service? | — | — | — | — | — | — |
| 重启后自动续接 | Auto-resume after restart | — | — | — | — | — | — |
| 重试 | Retry | — | — | — | — | — | — |
| 重试部署 | Retry deployment | — | — | — | — | — | — |
| 重试登录 | Retry sign-in | — | — | — | — | — | — |
| 重试加载 Agent | Retry loading Agent | — | — | — | — | — | — |
| 重试连接 | Retry connection | — | — | — | — | — | — |
| 重新打招呼 | Say hello again | — | — | — | — | — | — |
| 重新发送 | Resend | — | — | — | — | — | — |
| 重新连接 | Reconnect | — | — | — | — | — | — |
| 重新生成配对二维码 | Regenerate pairing QR code | — | — | — | — | — | — |
| 周到克制、条理分明，主动把风险和边界替你想在前头 | Considerate and restrained, clear and structured, and proactive about risks and boundaries | — | — | — | — | — | — |
| 主动停止和执行失败不提醒 | No notification for manual stops or failures | — | — | — | — | — | — |
| 主工作区 | Primary workspace | — | — | — | — | — | — |
| 主机名称 | Host name | — | — | — | — | — | — |
| 主机与服务 | Hosts & services | — | — | — | — | — | — |
| 主目录存在未提交冲突文件，已中止自动同步： | Uncommitted conflicting files in the primary directory; automatic sync stopped: | — | — | — | — | — | — |
| 主目录待同步 | Primary directory needs sync | — | — | — | — | — | — |
| 主目录分支提醒（无独立 Worktree） | Primary directory branch reminder (no separate Worktree) | — | — | — | — | — | — |
| 主目录偏离默认分支 | Primary directory off the default branch | — | — | — | — | — | — |
| 主目录状态 (—) | Primary directory status (—) | — | — | — | — | — | — |
| 状态与用量 | Status & usage | — | — | — | — | — | — |
| 准备安装包 | Prepare installation package | — | — | — | — | — | — |
| 准备运行环境 | Prepare runtime environment | — | — | — | — | — | — |
| 资料 | Profile | — | — | — | — | — | — |
| 子会话 · 关注 | Child session · watch | — | — | — | — | — | — |
| 子会话 · 任务 | Child session · task | — | — | — | — | — | — |
| 子会话与 Subagent | Child sessions and Subagent | — | — | — | — | — | — |
| 子任务 | Subtask | — | — | — | — | — | — |
| 子任务与会话 | Subtasks and sessions | — | — | — | — | — | — |
| 自定义 Agent | Custom Agent | — | — | — | — | — | — |
| 自定义 Agent… | Custom Agent… | — | — | — | — | — | — |
| 自定义 MCP | Custom MCP | — | — | — | — | — | — |
| 自定义 MCP 地址（可选） | Custom MCP URL (optional) | — | — | — | — | — | — |
| 自定义 OpenAPI 地址（可选） | Custom OpenAPI URL (optional) | — | — | — | — | — | — |
| 自定义（cron） | Custom (cron) | — | — | — | — | — | — |
| 自定义风格 | Custom style | — | — | — | — | — | — |
| 自定义服务器地址 | Custom server address | — | — | — | — | — | — |
| 自定义口吻说明（必填更贴合） | Custom tone description (required for a better fit) | — | — | — | — | — | — |
| 自定义色 | Custom color | — | — | — | — | — | — |
| 自定义主题背景 | Custom theme background | — | — | — | — | — | — |
| 自定义主题色 | Custom theme color | — | — | — | — | — | — |
| 自动发现机器人最近会话 | Auto-discover the bot's recent sessions | — | — | — | — | — | — |
| 自动换行 | Auto wrap | — | — | — | — | — | — |
| 自动继续因重启或异常退出而中断的任务；已完成、主动停止和已归档的会话不续接。 | Automatically resume tasks interrupted by a restart or unexpected exit; completed, manually stopped, and archived sessions are not resumed. | — | — | — | — | — | — |
| 自动监听本地仓库的新提交（git.commit；取消勾选则改用专属 Webhook 触发） | Automatically watch local repositories for new commits (git.commit; uncheck to use a dedicated Webhook trigger instead) | — | — | — | — | — | — |
| 自动清理失效残留 | Auto-clean stale leftovers | — | — | — | — | — | — |
| 自动清理已同步 Worktree | Auto-clean synced Worktrees | — | — | — | — | — | — |
| 自动识别（优先内网 woa，自动回退公网 tapd.cn） | Auto-detect (prefer internal woa, fall back to public tapd.cn) | — | — | — | — | — | — |
| 自动选择 | Auto-select | — | — | — | — | — | — |
| 阻止自动休眠，屏幕仍可熄灭；合盖与手动休眠由系统控制。 | Prevents automatic sleep, but the screen can still turn off; closing the lid and manual sleep are controlled by the system. | — | — | — | — | — | — |
| 作用域（如 shared 或 project:name） | Scope (e.g. shared or project:name) | — | — | — | — | — | — |
| 作者 | Author | — | — | — | — | — | — |
| 作者能量状态 | Author energy status | — | — | — | — | — | — |
| Agent 操作 | Agent action | — | — | — | — | — | — |
| Agent 类型 | Agent type | — | — | — | — | — | — |
| Agent 列表暂不可用。 | Agent list is temporarily unavailable. | — | — | — | — | — | — |
| Agent 默认模型 | Agent default model | — | — | — | — | — | — |
| Agent 设置 | Agent settings | — | — | — | — | — | — |
| Agent 同步（来源） | Agent sync (sources) | — | — | — | — | — | — |
| Agent 图标 | Agent icon | — | — | — | — | — | — |
| AI 生成头像与背景 | Generate avatar and background with AI | — | — | — | — | — | — |
| CLI 群发未授权 | CLI broadcast not authorized | — | — | — | — | — | — |
| CLI 群发已授权 | CLI broadcast authorized | — | — | — | — | — | — |
| CLI 已授权 | CLI authorized | — | — | — | — | — | — |
| CLI 已授权 · 轮询中 | CLI authorized · polling | — | — | — | — | — | — |
| CLI 已授权 · 长连接未订阅 | CLI authorized · long connection not subscribed | — | — | — | — | — | — |
| CLI 已授权 · 长连接已订阅 | CLI authorized · long connection subscribed | — | — | — | — | — | — |
| Crew 计划等待确认 | Crew plan awaiting confirmation | — | — | — | — | — | — |
| Discord 服务器（可选） | Discord server (optional) | — | — | — | — | — | — |
| DSH 原生账号 | Native DSH account | — | — | — | — | — | — |
| DSH 账号（二级管理） | DSH account (secondary management) | — | — | — | — | — | — |
| Git 操作失败 | Git operation failed | — | — | — | — | — | — |
| Git 地址 | Git URL | — | — | — | — | — | — |
| Git 工作位置 | Git working location | — | — | — | — | — | — |
| Git 切换分支 | Git branch switch | — | — | — | — | — | — |
| Git 新提交 | New Git commit | — | — | — | — | — | — |
| GitHub 仓库（可选，owner/repo） | GitHub repository (optional, owner/repo) | — | — | — | — | — | — |
| Google 账号邮箱（可选） | Google account email (optional) | — | — | — | — | — | — |
| H.264 MP4，最大 100 MB | H.264 MP4, up to 100 MB | — | — | — | — | — | — |
| Hook 提示 | Hook prompt | — | — | — | — | — | — |
| Kode 服务版本较旧，更新后才能使用任务板。 | The Kode service is outdated. Update it to use the board. | — | — | — | — | — | — |
| Kode 设置分区 | Kode settings section | — | — | — | — | — | — |
| Kode 设置面板尚未就绪，请稍后重试。 | The Kode settings panel isn't ready yet, please try again later. | — | — | — | — | — | — |
| Kode 手机 App 一次性配对二维码 | Kode mobile app one-time pairing QR code | — | — | — | — | — | — |
| Kode 通知 | Kode notifications | — | — | — | — | — | — |
| Kode 用户 | Kode user | — | — | — | — | — | — |
| Kode 账号 | Kode account | — | — | — | — | — | — |
| Kode 终端 | Kode terminal | — | — | — | — | — | — |
| Kode 主机传输插件尚未就绪。 | The Kode host transport plugin isn't ready yet. | — | — | — | — | — | — |
| Linear 团队（可选） | Linear team (optional) | — | — | — | — | — | — |
| MCP 登录失败 | MCP sign-in failed | — | — | — | — | — | — |
| MCP 服务器 URL | MCP server URL | — | — | — | — | — | — |
| MCP 入口 | MCP entry | — | — | — | — | — | — |
| MCP 应用已绑定到此伙伴 | MCP app bound to this partner | — | — | — | — | — | — |
| More · 查看更多历史提交 | More · View older commits | — | — | — | — | — | — |
| OpenAPI 应用密钥（api_password，可选） | OpenAPI app secret (api_password, optional) | — | — | — | — | — | — |
| OpenAPI 应用账号（api_user，可选） | OpenAPI app account (api_user, optional) | — | — | — | — | — | — |
| PalmX 绑定二维码 | PalmX binding QR code | — | — | — | — | — | — |
| PTC 模式 | PTC mode | — | — | — | — | — | — |
| Skills 已同步 | Skills synced | — | — | — | — | — | — |
| Slack 工作区（可选） | Slack workspace (optional) | — | — | — | — | — | — |
| Squash 合入，同步主目录后即可清理 | Squash merged; can be cleaned up after syncing the primary directory | — | — | — | — | — | — |
| Squash 合入远端（不自动合回主目录） | Squash merged to remote (no automatic merge back to the primary directory) | — | — | — | — | — | — |
| src/**  或  docs/*.md | src/**  or  docs/*.md | — | — | — | — | — | — |
| SSH 部署进度 | SSH deployment progress | — | — | — | — | — | — |
| SSH 地址 | SSH address | — | — | — | — | — | — |
| SSH 端口 | SSH port | — | — | — | — | — | — |
| SSH 连接 | SSH connection | — | — | — | — | — | — |
| SSH 配置别名或 user@host | SSH config alias or user@host | — | — | — | — | — | — |
| SSH 配置文件（可选） | SSH config file (optional) | — | — | — | — | — | — |
| SSH 主机连接尚未就绪，请重试。 | The SSH host connection isn't ready yet. Please try again. | — | — | — | — | — | — |
| SSH 主机已就绪 | SSH host ready | — | — | — | — | — | — |
| Subagent 失败 | Subagent failed | — | — | — | — | — | — |
| Subagent 正在处理任务。 | Subagent is working on the task. | — | — | — | — | — | — |
| Subagent 状态已更新。 | Subagent status updated. | — | — | — | — | — | — |
| TAPD 服务网络 | TAPD service network | — | — | — | — | — | — |
| TAPD 服务暂不可用 | TAPD service temporarily unavailable | — | — | — | — | — | — |
| TAPD 个人访问令牌（Token，仅保存在本机） | TAPD Personal Access Token (stored only on this computer) | — | — | — | — | — | — |
| TAPD 需求与缺陷 | TAPD stories and bugs | — | — | — | — | — | — |
| userid 或群 chat_id | userid or group chat_id | — | — | — | — | — | — |
| Worktree 操作失败。 | Worktree operation failed. | — | — | — | — | — | — |
| Worktree 列表 | Worktree list | — | — | — | — | — | — |
| Worktree 视图切换 | Worktree view switch | — | — | — | — | — | — |
| Worktree 项目树 | Worktree project tree | — | — | — | — | — | — |
| worktree 已创建；主机已切换，请返回原主机继续。 | Worktree created; host changed. Return to the original host to continue. | — | — | — | — | — | — |
| Worktree 自动清理设置 | Worktree auto-cleanup settings | — | — | — | — | — | — |
