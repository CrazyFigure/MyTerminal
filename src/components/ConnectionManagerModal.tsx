/* 本模块由 App 入口按功能域拆出，保留原组件行为与状态订阅方式。 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Check, Copy, Folder, FolderMinus, GripVertical, Pencil, Play, Plus, Save, Search, Trash2, X } from 'lucide-react';
import { searchConnections } from '../domain/connections/search';
import { ProtocolIcon } from './ProtocolIcon';
import { useShallow } from 'zustand/react/shallow';
import { translate, type TranslationKey } from '../i18n';
import { useAppStore } from '../store';
import { Tooltip } from './Tooltip';
import { beginResize, clamp } from '../app/layout';
import {
  buildConnectionGroupTree,
  collectOrderedGroupPaths,
  connectionManagerResizerWidth,
  connectionManagerSidebarDefaultWidth,
  connectionManagerSidebarMaxWidth,
  connectionManagerSidebarMinWidth,
  connectionManagerTableMinWidth,
  connectionTableActionMinWidth,
  connectionTableColumnLimits,
  connectionTableDefaultColumnWidths,
  isConnectionGroupOrChildPath,
  isConnectionInExactGroupPath,
  isPointInsideElement,
  moveGroupBlockToEnd,
  moveGroupBlockToInsert,
  moveItemToEnd,
  moveItemToInsert,
  normalizeConnectionGroupPath,
  resolveInsertPlacement,
  sortConnectionsByOrder,
  ungroupedGroupPath,
  useFlipListAnimation,
  type ConnectionGroupNode,
  type ConnectionManagerDragState,
  type ConnectionManagerDropTarget,
  type InsertPlacement,
} from '../app/connectionGroups';

export function ConnectionGroupTree({
  nodes,
  depth = 0,
  selectedPath,
  onSelect,
  onDelete,
  dragState,
  dropTarget,
  onStartGroupDrag,
  editLabel,
  deleteLabel,
  newSubGroupLabel,
  inlineEditingPath,
  inlineEditDraft,
  onInlineEditDraftChange,
  onStartInlineEdit,
  onSaveInlineEdit,
  onCancelInlineEdit,
  inlineCreatingParentPath,
  inlineCreateDraft,
  onInlineCreateDraftChange,
  onStartInlineCreateSubgroup,
  onSaveInlineCreateSubgroup,
  onCancelInlineCreateSubgroup,
  saveGroupLabel,
  cancelGroupLabel,
  groupNamePlaceholder,
}: {
  nodes: ConnectionGroupNode[];
  depth?: number;
  selectedPath: string;
  onSelect: (path: string) => void;
  onDelete: (path: string) => void;
  dragState: ConnectionManagerDragState;
  dropTarget: ConnectionManagerDropTarget;
  onStartGroupDrag: (event: ReactPointerEvent<HTMLButtonElement>, path: string, label: string) => void;
  editLabel: string;
  deleteLabel: string;
  newSubGroupLabel: string;
  inlineEditingPath: string | null;
  inlineEditDraft: string;
  onInlineEditDraftChange: (val: string) => void;
  onStartInlineEdit: (node: ConnectionGroupNode) => void;
  onSaveInlineEdit: () => void;
  onCancelInlineEdit: () => void;
  inlineCreatingParentPath: string | null;
  inlineCreateDraft: string;
  onInlineCreateDraftChange: (val: string) => void;
  onStartInlineCreateSubgroup: (parentPath: string) => void;
  onSaveInlineCreateSubgroup: () => void;
  onCancelInlineCreateSubgroup: () => void;
  saveGroupLabel: string;
  cancelGroupLabel: string;
  groupNamePlaceholder: string;
}) {
  return (
    <div className="connection-group-children">
      {nodes.map((node) => {
        const isEditingThis = inlineEditingPath === node.path;
        return (
          <div key={node.path} className="connection-group-node">
            {isEditingThis ? (
              <div
                className="connection-group-row inline-editing"
                // 收紧分组编辑行左侧内边距，减少水平空白占用
                style={{ paddingLeft: `${2 + depth * 12}px` }}
              >
                <Folder size={14} className="group-node-icon" />
                <input
                  autoFocus
                  className="inline-group-input"
                  value={inlineEditDraft}
                  onChange={(e) => onInlineEditDraftChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      onSaveInlineEdit();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      onCancelInlineEdit();
                    }
                  }}
                />
                <div className="connection-group-inline-actions">
                  <Tooltip content={saveGroupLabel} side="top">
                    <button
                      type="button"
                      className="icon-button tiny success-button"
                      onClick={onSaveInlineEdit}
                      aria-label={saveGroupLabel}
                    >
                      <Check size={13} />
                    </button>
                  </Tooltip>
                  <Tooltip content={cancelGroupLabel} side="top">
                    <button
                      type="button"
                      className="icon-button tiny"
                      onClick={onCancelInlineEdit}
                      aria-label={cancelGroupLabel}
                    >
                      <X size={13} />
                    </button>
                  </Tooltip>
                </div>
              </div>
            ) : (
              <div
                data-group-path={node.path}
                className={`connection-group-row ${selectedPath === node.path ? 'is-selected' : ''} ${dragState?.type === 'group' && dragState.path === node.path ? 'is-dragging' : ''} ${dropTarget?.type === 'connection-group' && dropTarget.groupPath === node.path ? 'is-drop-target' : ''} ${dropTarget?.type === 'group-insert' && dropTarget.groupPath === node.path ? `is-drop-${dropTarget.placement}` : ''}`}
                // 收紧分组项左侧内边距，减少抓手左侧空白，为分组名预留更多显示宽度
                style={{ paddingLeft: `${2 + depth * 12}px` }}
              >
                <Tooltip content={`拖动分组 ${node.path}`} side="right">
                  <button
                    aria-label={`拖动分组 ${node.path}`}
                    className="drag-handle"
                    onPointerDown={(event) => onStartGroupDrag(event, node.path, node.name)}
                    type="button"
                  >
                    <GripVertical size={14} />
                  </button>
                </Tooltip>
                <Tooltip content={node.path} side="right">
                  <button
                    className="connection-group-button"
                    onClick={() => onSelect(node.path)}
                    type="button"
                  >
                    <Folder size={14} />
                    <span>{node.name}</span>
                  </button>
                </Tooltip>
                <div className="connection-group-actions">
                  {/* 分组项仅保留编辑和删除操作，新建分组统一由顶部入口处理 */}
                  <Tooltip content={editLabel} side="top">
                    <button
                      aria-label={`${editLabel}: ${node.path}`}
                      className="icon-button tiny"
                      onClick={() => onStartInlineEdit(node)}
                      type="button"
                    >
                      <Pencil size={13} />
                    </button>
                  </Tooltip>
                  <Tooltip content={deleteLabel} side="top">
                    <button
                      aria-label={`${deleteLabel}: ${node.path}`}
                      className="icon-button tiny danger-button"
                      onClick={() => onDelete(node.path)}
                      type="button"
                    >
                      <Trash2 size={13} />
                    </button>
                  </Tooltip>
                </div>
              </div>
            )}

            {/* 内联新建子分组输入行 */}
            {inlineCreatingParentPath === node.path && (
              <div
                className="connection-group-row inline-creating"
                // 收紧内联新建子分组行左侧内边距
                style={{ paddingLeft: `${2 + (depth + 1) * 12}px` }}
              >
                <Folder size={14} className="group-node-icon muted" />
                <input
                  autoFocus
                  className="inline-group-input"
                  placeholder={groupNamePlaceholder}
                  value={inlineCreateDraft}
                  onChange={(e) => onInlineCreateDraftChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      onSaveInlineCreateSubgroup();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      onCancelInlineCreateSubgroup();
                    }
                  }}
                />
                <div className="connection-group-inline-actions">
                  <Tooltip content={saveGroupLabel} side="top">
                    <button
                      type="button"
                      className="icon-button tiny success-button"
                      onClick={onSaveInlineCreateSubgroup}
                      aria-label={saveGroupLabel}
                    >
                      <Check size={13} />
                    </button>
                  </Tooltip>
                  <Tooltip content={cancelGroupLabel} side="top">
                    <button
                      type="button"
                      className="icon-button tiny"
                      onClick={onCancelInlineCreateSubgroup}
                      aria-label={cancelGroupLabel}
                    >
                      <X size={13} />
                    </button>
                  </Tooltip>
                </div>
              </div>
            )}

            {node.children.length ? (
              <ConnectionGroupTree
                nodes={node.children}
                depth={depth + 1}
                selectedPath={selectedPath}
                onDelete={onDelete}
                onSelect={onSelect}
                dragState={dragState}
                dropTarget={dropTarget}
                onStartGroupDrag={onStartGroupDrag}
                deleteLabel={deleteLabel}
                editLabel={editLabel}
                newSubGroupLabel={newSubGroupLabel}
                inlineEditingPath={inlineEditingPath}
                inlineEditDraft={inlineEditDraft}
                onInlineEditDraftChange={onInlineEditDraftChange}
                onStartInlineEdit={onStartInlineEdit}
                onSaveInlineEdit={onSaveInlineEdit}
                onCancelInlineEdit={onCancelInlineEdit}
                inlineCreatingParentPath={inlineCreatingParentPath}
                inlineCreateDraft={inlineCreateDraft}
                onInlineCreateDraftChange={onInlineCreateDraftChange}
                onStartInlineCreateSubgroup={onStartInlineCreateSubgroup}
                onSaveInlineCreateSubgroup={onSaveInlineCreateSubgroup}
                onCancelInlineCreateSubgroup={onCancelInlineCreateSubgroup}
                saveGroupLabel={saveGroupLabel}
                cancelGroupLabel={cancelGroupLabel}
                groupNamePlaceholder={groupNamePlaceholder}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}



export function ConnectionManagerModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [selectedGroupPath, setSelectedGroupPath] = useState(ungroupedGroupPath);
  // 原位内联编辑（重命名）状态
  const [inlineEditingNode, setInlineEditingNode] = useState<ConnectionGroupNode | null>(null);
  const [inlineEditDraft, setInlineEditDraft] = useState('');
  // 原位内联新建子分组状态
  const [inlineCreatingParentPath, setInlineCreatingParentPath] = useState<string | null>(null);
  const [inlineCreateDraft, setInlineCreateDraft] = useState('');
  // 顶部现代化新建分组面板状态
  const [showTopGroupCreator, setShowTopGroupCreator] = useState(false);
  const [topCreatorParent, setTopCreatorParent] = useState('');
  const [topCreatorDraft, setTopCreatorDraft] = useState('');
  // 连接管理拖拽状态只保存在弹窗内，用于区分连接移动、连接排序和分组排序三种放置目标。
  const [dragState, setDragState] = useState<ConnectionManagerDragState>(null);
  const [dropTarget, setDropTarget] = useState<ConnectionManagerDropTarget>(null);
  const [connectionTableColumnWidths, setConnectionTableColumnWidths] = useState(connectionTableDefaultColumnWidths);
  const [groupSidebarWidth, setGroupSidebarWidth] = useState(connectionManagerSidebarDefaultWidth);
  const dragStateRef = useRef<ConnectionManagerDragState>(null);
  const dropTargetRef = useRef<ConnectionManagerDropTarget>(null);
  const managerWasOpenRef = useRef(false);
  const connectionManagerLayoutRef = useRef<HTMLDivElement | null>(null);
  const groupSidebarRef = useRef<HTMLElement | null>(null);
  const connectionTableBodyRef = useRef<HTMLDivElement | null>(null);
  const {
    connections,
    createConnectionGroup,
    deleteConnection,
    deleteConnectionGroup,
    duplicateConnection,
    moveConnectionToGroup,
    openConnectionForm,
    openSession,
    renameConnectionGroup,
    reorderConnectionGroups,
    reorderConnections,
    settings,
  } = useAppStore(
    useShallow((state) => ({
      connections: state.connections,
      createConnectionGroup: state.createConnectionGroup,
      deleteConnection: state.deleteConnection,
      deleteConnectionGroup: state.deleteConnectionGroup,
      duplicateConnection: state.duplicateConnection,
      moveConnectionToGroup: state.moveConnectionToGroup,
      openConnectionForm: state.openConnectionForm,
      openSession: state.openSession,
      renameConnectionGroup: state.renameConnectionGroup,
      reorderConnectionGroups: state.reorderConnectionGroups,
      reorderConnections: state.reorderConnections,
      settings: state.settings,
    })),
  );
  const t = (key: TranslationKey, replacements?: Record<string, string | number>) =>
    translate(settings.uiLanguage, key, replacements);
  const orderedConnections = useMemo(() => sortConnectionsByOrder(connections, settings.connectionOrder), [connections, settings.connectionOrder]);
  const orderedGroupPaths = useMemo(() => collectOrderedGroupPaths(settings.connectionGroups, connections), [connections, settings.connectionGroups]);
  const [query, setQuery] = useState('');
  const ungroupedLabel = t('ungroupedConnections');
  const search = useMemo(
    () => searchConnections(query, orderedConnections, orderedGroupPaths, ungroupedLabel),
    [query, orderedConnections, orderedGroupPaths, ungroupedLabel],
  );
  const groups = useMemo(
    () => buildConnectionGroupTree(search?.groupPaths ?? settings.connectionGroups, search?.connections ?? orderedConnections),
    [search, orderedConnections, settings.connectionGroups],
  );
  // 搜索时跨分组展示，清空恢复原选择，点击目录则直接进入该分组。
  const selectGroup = (path: string) => {
    setQuery('');
    setSelectedGroupPath(path);
  };
  const firstSelectableGroupPath = orderedGroupPaths[0] ?? ungroupedGroupPath;
  const visibleConnections = useMemo(() => {
    if (search) return search.connections;
    if (selectedGroupPath === ungroupedGroupPath) {
      return orderedConnections.filter((connection) => !normalizeConnectionGroupPath(connection.groupPath));
    }

    return orderedConnections.filter((connection) => isConnectionInExactGroupPath(connection.groupPath, selectedGroupPath));
  }, [orderedConnections, selectedGroupPath, search]);
  const connectionTableGridTemplate = useMemo(
    () => `${connectionTableColumnWidths.map((width) => `${width}px`).join(' ')} minmax(${connectionTableActionMinWidth}px, 1fr)`,
    [connectionTableColumnWidths],
  );
  const connectionTableGridMinWidth = useMemo(
    () => connectionTableColumnWidths.reduce((total, width) => total + width, 0) + connectionTableActionMinWidth + 48,
    [connectionTableColumnWidths],
  );
  const connectionTableGridStyle = useMemo<CSSProperties>(
    () => ({ gridTemplateColumns: connectionTableGridTemplate, minWidth: connectionTableGridMinWidth }),
    [connectionTableGridMinWidth, connectionTableGridTemplate],
  );
  const beginConnectionTableColumnResize = useCallback((event: ReactPointerEvent<HTMLButtonElement>, columnIndex: number) => {
    const startWidth = connectionTableColumnWidths[columnIndex] ?? connectionTableDefaultColumnWidths[columnIndex] ?? 120;
    const limits = connectionTableColumnLimits[columnIndex] ?? { min: 80, max: 360 };

    // 连接列表列宽只服务当前管理弹窗的阅读和对比，不写入配置，避免临时操作污染持久设置。
    beginResize(event, (moveEvent, startX) => {
      const nextWidth = clamp(startWidth + moveEvent.clientX - startX, limits.min, limits.max);
      setConnectionTableColumnWidths((current) => current.map((width, index) => (index === columnIndex ? nextWidth : width)));
    });
  }, [connectionTableColumnWidths]);
  const beginConnectionManagerSidebarResize = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const startWidth = groupSidebarWidth;
    const layoutWidth = connectionManagerLayoutRef.current?.getBoundingClientRect().width ?? 0;
    const dynamicMaxWidth = layoutWidth > 0
      ? layoutWidth - connectionManagerTableMinWidth - connectionManagerResizerWidth
      : connectionManagerSidebarMaxWidth;
    const maxWidth = Math.max(
      connectionManagerSidebarMinWidth,
      Math.min(connectionManagerSidebarMaxWidth, dynamicMaxWidth),
    );

    // 拖动时同步更新 CSS 变量，左右面板即时预览；松手后保留本次弹窗中的宽度。
    beginResize(event, (moveEvent, startX) => {
      setGroupSidebarWidth(clamp(
        startWidth + moveEvent.clientX - startX,
        connectionManagerSidebarMinWidth,
        maxWidth,
      ));
    });
  }, [groupSidebarWidth]);
  const handleConnectionManagerSidebarResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const resizeStep = event.shiftKey ? 40 : 10;
    const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!direction) {
      return;
    }

    event.preventDefault();
    setGroupSidebarWidth((current) => clamp(
      current + direction * resizeStep,
      connectionManagerSidebarMinWidth,
      connectionManagerSidebarMaxWidth,
    ));
  }, []);
  useFlipListAnimation(groupSidebarRef, '[data-group-path]', [orderedGroupPaths.join('|')]);
  useFlipListAnimation(connectionTableBodyRef, '[data-connection-id]', [visibleConnections.map((connection) => connection.id).join('|')]);
  // 顶部现代化新建分组面板计算属性
  const topResolvedPath = useMemo(() => {
    const full = topCreatorParent ? `${topCreatorParent}/${topCreatorDraft}` : topCreatorDraft;
    return normalizeConnectionGroupPath(full);
  }, [topCreatorParent, topCreatorDraft]);
  const topResolvedSegments = useMemo(() => {
    return topResolvedPath ? topResolvedPath.split('/').filter(Boolean) : [];
  }, [topResolvedPath]);
  const canSaveTopCreatedGroup = Boolean(topResolvedPath);

  const startCreateGroup = () => {
    setTopCreatorParent(selectedGroupPath && selectedGroupPath !== ungroupedGroupPath ? selectedGroupPath : '');
    setTopCreatorDraft('');
    setShowTopGroupCreator(true);
    setInlineEditingNode(null);
    setInlineCreatingParentPath(null);
  };

  const saveTopCreatedGroup = async () => {
    if (!topResolvedPath) {
      return;
    }
    const savedPath = await createConnectionGroup(topResolvedPath);
    if (!savedPath) {
      return;
    }
    setSelectedGroupPath(savedPath);
    setShowTopGroupCreator(false);
    setTopCreatorDraft('');
  };

  const startInlineEdit = (node: ConnectionGroupNode) => {
    setInlineEditingNode(node);
    setInlineEditDraft(node.name);
    setInlineCreatingParentPath(null);
    setShowTopGroupCreator(false);
  };

  const cancelInlineEdit = () => {
    setInlineEditingNode(null);
    setInlineEditDraft('');
  };

  const saveInlineEdit = async () => {
    if (!inlineEditingNode) {
      return;
    }
    const draft = inlineEditDraft.trim();
    if (!draft) {
      cancelInlineEdit();
      return;
    }
    const parentPath = inlineEditingNode.path.slice(0, -inlineEditingNode.name.length).replace(/\/$/, '');
    const targetPath = draft.startsWith('/') ? draft : (parentPath ? `${parentPath}/${draft}` : draft);
    const normalized = normalizeConnectionGroupPath(targetPath);
    if (!normalized || normalized === inlineEditingNode.path) {
      cancelInlineEdit();
      return;
    }
    const savedPath = await renameConnectionGroup(inlineEditingNode.path, normalized);
    if (savedPath) {
      setSelectedGroupPath(savedPath);
    }
    cancelInlineEdit();
  };

  const startInlineCreateSubgroup = (parentPath: string) => {
    setInlineCreatingParentPath(parentPath);
    setInlineCreateDraft('');
    setInlineEditingNode(null);
    setShowTopGroupCreator(false);
  };

  const cancelInlineCreateSubgroup = () => {
    setInlineCreatingParentPath(null);
    setInlineCreateDraft('');
  };

  const saveInlineCreateSubgroup = async () => {
    if (!inlineCreatingParentPath) {
      return;
    }
    const draft = inlineCreateDraft.trim();
    if (!draft) {
      cancelInlineCreateSubgroup();
      return;
    }
    const fullPath = `${inlineCreatingParentPath}/${draft}`;
    const normalized = normalizeConnectionGroupPath(fullPath);
    if (!normalized) {
      return;
    }
    const savedPath = await createConnectionGroup(normalized);
    if (savedPath) {
      setSelectedGroupPath(savedPath);
    }
    cancelInlineCreateSubgroup();
  };

  const requestDeleteGroup = (path: string) => {
    // 删除确认需要明确告诉用户连接数量，因为确认后会级联删除连接而不是移动到未分组。
    const connectionCount = connections.filter((connection) => isConnectionGroupOrChildPath(connection.groupPath, path)).length;
    if (!window.confirm(t('deleteGroupConfirm', { path, count: connectionCount }))) {
      return;
    }

    void deleteConnectionGroup(path).then(() => {
      if (selectedGroupPath === path || selectedGroupPath.startsWith(`${path}/`)) {
        setSelectedGroupPath(ungroupedGroupPath);
      }
      if (inlineEditingNode && (inlineEditingNode.path === path || inlineEditingNode.path.startsWith(`${path}/`))) {
        cancelInlineEdit();
      }
      if (inlineCreatingParentPath && (inlineCreatingParentPath === path || inlineCreatingParentPath.startsWith(`${path}/`))) {
        cancelInlineCreateSubgroup();
      }
    });
  };
  const handleDropConnectionToGroup = (connectionId: string, groupPath: string) => {
    setDragState(null);
    setDropTarget(null);
    void moveConnectionToGroup(connectionId, groupPath === ungroupedGroupPath ? undefined : groupPath);
  };
  const handleReorderGroup = (sourcePath: string, targetPath: string, placement: InsertPlacement) => {
    setDragState(null);
    setDropTarget(null);
    void reorderConnectionGroups(moveGroupBlockToInsert(orderedGroupPaths, sourcePath, targetPath, placement));
  };
  const handleReorderGroupToEnd = (sourcePath: string) => {
    setDragState(null);
    setDropTarget(null);
    void reorderConnectionGroups(moveGroupBlockToEnd(orderedGroupPaths, sourcePath));
  };
  const handleReorderConnection = (sourceId: string, targetId: string, placement: InsertPlacement) => {
    setDragState(null);
    setDropTarget(null);
    const currentIds = orderedConnections.map((connection) => connection.id);
    void reorderConnections(moveItemToInsert(currentIds, sourceId, targetId, placement));
  };
  const handleReorderConnectionToEnd = (sourceId: string) => {
    setDragState(null);
    setDropTarget(null);
    const currentIds = orderedConnections.map((connection) => connection.id);
    void reorderConnections(moveItemToEnd(currentIds, sourceId));
  };
  const resolveConnectionManagerDropTarget = (event: PointerEvent, currentDrag: NonNullable<ConnectionManagerDragState>): ConnectionManagerDropTarget => {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const targetConnection = target?.closest<HTMLElement>('[data-connection-id]');
    const targetGroup = target?.closest<HTMLElement>('[data-group-path]');
    const targetUngrouped = target?.closest<HTMLElement>('[data-ungrouped-drop-target]');

    // 拖动连接时，连接行表示排序插入点；左侧分组行表示移动到该分组，未分组固定入口表示清空分组。
    if (currentDrag.type === 'connection') {
      const targetConnectionId = targetConnection?.dataset.connectionId;
      if (targetConnectionId === currentDrag.id) {
        return null;
      }
      if (targetConnectionId) {
        return {
          type: 'connection-insert',
          connectionId: targetConnectionId,
          placement: resolveInsertPlacement(event, targetConnection),
        };
      }

      const targetGroupPath = targetGroup?.dataset.groupPath;
      if (targetGroupPath) {
        return { type: 'connection-group', groupPath: targetGroupPath };
      }
      if (targetUngrouped) {
        return { type: 'connection-ungrouped' };
      }
      if (isPointInsideElement(event, connectionTableBodyRef.current)) {
        return { type: 'connection-end' };
      }
      return null;
    }

    const targetGroupPath = targetGroup?.dataset.groupPath;
    if (targetGroupPath && (targetGroupPath === currentDrag.path || isConnectionGroupOrChildPath(targetGroupPath, currentDrag.path))) {
      return null;
    }
    if (targetGroupPath) {
      return {
        type: 'group-insert',
        groupPath: targetGroupPath,
        placement: resolveInsertPlacement(event, targetGroup),
      };
    }
    if (isPointInsideElement(event, groupSidebarRef.current)) {
      return { type: 'group-end' };
    }
    return null;
  };
  const startConnectionManagerDrag = (
    event: ReactPointerEvent<HTMLButtonElement>,
    item:
      | { type: 'connection'; id: string; label: string }
      | { type: 'group'; path: string; label: string },
  ) => {
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);

    // 连接管理使用 pointer 拖拽，不依赖 WebView 原生 drag/drop，避免 Windows Tauri 文件拖放拦截列表排序。
    const basePosition = {
      originX: event.clientX,
      originY: event.clientY,
      currentX: event.clientX,
      currentY: event.clientY,
    };
    if (item.type === 'connection') {
      setDragState({ ...basePosition, type: 'connection', id: item.id, label: item.label });
      return;
    }
    setDragState({ ...basePosition, type: 'group', path: item.path, label: item.label });
  };

  useEffect(() => {
    dragStateRef.current = dragState;
  }, [dragState]);

  useEffect(() => {
    dropTargetRef.current = dropTarget;
  }, [dropTarget]);

  useEffect(() => {
    if (!open) {
      managerWasOpenRef.current = false;
      setQuery('');
      setDragState(null);
      setDropTarget(null);
      return;
    }
    if (managerWasOpenRef.current) {
      return;
    }

    // 连接管理每次打开时默认落到第一个真实分组；没有分组时才选固定底部的未分组。
    setSelectedGroupPath(firstSelectableGroupPath);
    managerWasOpenRef.current = true;
  }, [firstSelectableGroupPath, open]);

  useEffect(() => {
    if (!dragState) {
      return;
    }

    const handlePointerMove = (event: PointerEvent) => {
      setDragState((current) => {
        if (!current) {
          return current;
        }

        const nextDropTarget = resolveConnectionManagerDropTarget(event, current);
        setDropTarget((previous) => (
          JSON.stringify(previous) === JSON.stringify(nextDropTarget) ? previous : nextDropTarget
        ));
        return { ...current, currentX: event.clientX, currentY: event.clientY };
      });
    };

    const handlePointerUp = (event: PointerEvent) => {
      const currentDrag = dragStateRef.current;
      if (!currentDrag) {
        setDragState(null);
        setDropTarget(null);
        return;
      }

      const finalDropTarget = dropTargetRef.current ?? resolveConnectionManagerDropTarget(event, currentDrag);
      setDragState(null);
      setDropTarget(null);

      // 落点按最具体的连接行优先，其次分组行，最后是固定的未分组入口。
      if (currentDrag.type === 'connection') {
        if (finalDropTarget?.type === 'connection-insert') {
          handleReorderConnection(currentDrag.id, finalDropTarget.connectionId, finalDropTarget.placement);
          return;
        }
        if (finalDropTarget?.type === 'connection-end') {
          handleReorderConnectionToEnd(currentDrag.id);
          return;
        }
        if (finalDropTarget?.type === 'connection-group') {
          handleDropConnectionToGroup(currentDrag.id, finalDropTarget.groupPath);
          return;
        }
        if (finalDropTarget?.type === 'connection-ungrouped') {
          handleDropConnectionToGroup(currentDrag.id, ungroupedGroupPath);
          return;
        }
      }

      if (currentDrag.type === 'group') {
        if (finalDropTarget?.type === 'group-insert') {
          handleReorderGroup(currentDrag.path, finalDropTarget.groupPath, finalDropTarget.placement);
          return;
        }
        if (finalDropTarget?.type === 'group-end') {
          handleReorderGroupToEnd(currentDrag.path);
          return;
        }
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp, { once: true });
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [Boolean(dragState)]);

  if (!open) {
    return null;
  }

  return (
    <div className="modal-backdrop">
      <div className="modal card modal-wide">
        <div className="modal-header connection-manager-header">
          <div>
            <h3>{t('connectionManagerTitle')}</h3>
          </div>
          <div className="history-search-container">
            <Search className="history-search-icon" size={14} />
            <input
              className="history-search-input"
              aria-label={t('connectionSearchPlaceholder')}
              placeholder={t('connectionSearchPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query && !event.nativeEvent.isComposing) {
                  event.stopPropagation();
                  setQuery('');
                }
              }}
            />
            {query && (
              <Tooltip content={t('clear')} delayDuration={100} side="top">
                <button className="history-search-clear-button" aria-label={t('clear')} onClick={() => setQuery('')} type="button">
                  <X size={12} />
                </button>
              </Tooltip>
            )}
          </div>
          <div className="section-row compact">
            <button
              className="primary-button"
              onClick={() => openConnectionForm(undefined, selectedGroupPath === ungroupedGroupPath ? undefined : selectedGroupPath)}
              type="button"
            >
              <Plus size={16} /> {t('newConnection')}
            </button>
            <button className="icon-button" onClick={onClose} type="button">
              <X size={18} />
            </button>
          </div>
        </div>

        <div
          className="connection-manager-layout"
          ref={connectionManagerLayoutRef}
          style={{ '--connection-group-sidebar-width': `${groupSidebarWidth}px` } as CSSProperties}
        >
          <aside
            className={`connection-groups-sidebar ${dropTarget?.type === 'group-end' ? 'is-drop-end' : ''}`}
            ref={groupSidebarRef}
          >
            <div className="section-row compact">
              <strong>{t('connectionGroupsTitle')}</strong>
              <button className="secondary-button slim" onClick={startCreateGroup} type="button">
                <Plus size={14} /> {t('newGroup')}
              </button>
            </div>

            {showTopGroupCreator && (
              <div className="modern-group-creator-card">
                <div className="creator-card-header">
                  <span className="creator-card-title">{t('newGroup')}</span>
                  <Tooltip content={t('cancelGroupEdit')} side="top">
                    <button
                      type="button"
                      className="icon-button tiny"
                      onClick={() => setShowTopGroupCreator(false)}
                      aria-label={t('cancelGroupEdit')}
                    >
                      <X size={13} />
                    </button>
                  </Tooltip>
                </div>

                {/* 父级分组选择 */}
                <div className="creator-field">
                  <span className="creator-field-label">{t('parentGroup')}</span>
                  <select
                    className="creator-select"
                    value={topCreatorParent}
                    onChange={(event) => setTopCreatorParent(event.target.value)}
                  >
                    <option value="">{t('rootGroup')}</option>
                    {orderedGroupPaths.map((path) => (
                      <option key={path} value={path}>
                        📁 {path}
                      </option>
                    ))}
                  </select>
                </div>

                {/* 分组名称输入 */}
                <div className="creator-field">
                  <input
                    autoFocus
                    className="creator-input"
                    placeholder={t('groupNamePlaceholder')}
                    value={topCreatorDraft}
                    onChange={(event) => setTopCreatorDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void saveTopCreatedGroup();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        setShowTopGroupCreator(false);
                      }
                    }}
                  />
                </div>

                {/* 实时路径面包屑预览 */}
                {topResolvedPath && (
                  <div className="creator-preview">
                    <span className="creator-preview-label">{t('groupPreview')}:</span>
                    <div className="creator-preview-chips">
                      {topResolvedSegments.map((segment, index) => (
                        <span key={index} className="creator-preview-chip-group">
                          {index > 0 && <span className="preview-divider">/</span>}
                          <span className="preview-chip">{segment}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* 操作按钮 */}
                <div className="creator-card-actions">
                  <button
                    className="secondary-button slim"
                    onClick={() => setShowTopGroupCreator(false)}
                    type="button"
                  >
                    {t('cancelGroupEdit')}
                  </button>
                  <button
                    className="primary-button slim"
                    disabled={!canSaveTopCreatedGroup}
                    onClick={() => void saveTopCreatedGroup()}
                    type="button"
                  >
                    <Save size={13} /> {t('saveGroup')}
                  </button>
                </div>
              </div>
            )}

            <ConnectionGroupTree
              nodes={groups}
              selectedPath={search ? '' : selectedGroupPath}
              onDelete={requestDeleteGroup}
              onSelect={selectGroup}
              dragState={dragState}
              dropTarget={dropTarget}
              onStartGroupDrag={(event, path, label) => startConnectionManagerDrag(event, { type: 'group', path, label })}
              deleteLabel={t('deleteGroup')}
              editLabel={t('editGroup')}
              newSubGroupLabel={t('newSubGroup')}
              inlineEditingPath={inlineEditingNode?.path ?? null}
              inlineEditDraft={inlineEditDraft}
              onInlineEditDraftChange={setInlineEditDraft}
              onStartInlineEdit={startInlineEdit}
              onSaveInlineEdit={() => void saveInlineEdit()}
              onCancelInlineEdit={cancelInlineEdit}
              inlineCreatingParentPath={inlineCreatingParentPath}
              inlineCreateDraft={inlineCreateDraft}
              onInlineCreateDraftChange={setInlineCreateDraft}
              onStartInlineCreateSubgroup={startInlineCreateSubgroup}
              onSaveInlineCreateSubgroup={() => void saveInlineCreateSubgroup()}
              onCancelInlineCreateSubgroup={cancelInlineCreateSubgroup}
              saveGroupLabel={t('saveGroup')}
              cancelGroupLabel={t('cancelGroupEdit')}
              groupNamePlaceholder={t('groupNamePlaceholder')}
            />
            <div
              data-ungrouped-drop-target="true"
              className={`connection-group-row connection-group-row-ungrouped ${!search && selectedGroupPath === ungroupedGroupPath ? 'is-selected' : ''} ${dropTarget?.type === 'connection-ungrouped' ? 'is-drop-target' : ''} ${dropTarget?.type === 'group-end' ? 'is-drop-before' : ''}`}
              // 未分组行与根级分组保持相同的 2px 紧凑左内边距
              style={{ paddingLeft: '2px', display: search && !search.showUngrouped ? 'none' : undefined }}
            >
              <span className="drag-handle drag-handle-placeholder" aria-hidden="true" />
              {/* 未分组连接：采用带横杠减号的 FolderMinus 图标，表明无所属自定义分组，与树状管理连接解耦 */}
              <button
                className="connection-group-button"
                onClick={() => selectGroup(ungroupedGroupPath)}
                type="button"
              >
                <FolderMinus size={14} />
                <span>{t('ungroupedConnections')}</span>
              </button>
            </div>
          </aside>

          <Tooltip content={t('resizeConnectionPanels')} side="right">
            <button
              aria-label={t('resizeConnectionPanels')}
              aria-orientation="vertical"
              aria-valuemax={connectionManagerSidebarMaxWidth}
              aria-valuemin={connectionManagerSidebarMinWidth}
              aria-valuenow={Math.round(groupSidebarWidth)}
              className="connection-manager-resizer"
              onKeyDown={handleConnectionManagerSidebarResizeKeyDown}
              onPointerDown={beginConnectionManagerSidebarResize}
              role="separator"
              type="button"
            />
          </Tooltip>

          <section className="connection-table-shell">
            <div className="section-row compact">
              {/* 连接列表标题，去掉了右上角的连接数量统计 */}
              <strong>{t('connectionItemsTitle')}</strong>
            </div>

            <div className="connection-table-scroll">
              <div className="connection-table-header" style={connectionTableGridStyle}>
                <span className="connection-column-header" />
                {[t('fieldName'), t('fieldHost'), t('fieldPort'), t('fieldUsername')].map((label, index) => (
                  <span key={label} className="connection-column-header">
                    <span>{label}</span>
                    <Tooltip content={`调整${label}列宽`} side="top">
                      <button
                        aria-label={`调整${label}列宽`}
                        className="connection-column-resizer"
                        onPointerDown={(event) => beginConnectionTableColumnResize(event, index + 1)}
                        type="button"
                      />
                    </Tooltip>
                  </span>
                ))}
                <span className="connection-column-header" />
              </div>

              <div
                className={`connection-table-body ${dropTarget?.type === 'connection-end' ? 'is-drop-end' : ''}`}
                ref={connectionTableBodyRef}
              >
                {visibleConnections.length ? (
                  visibleConnections.map((connection) => (
                    <div
                      key={connection.id}
                      data-connection-id={connection.id}
                      className={`connection-table-row ${dragState?.type === 'connection' && dragState.id === connection.id ? 'is-dragging' : ''} ${dropTarget?.type === 'connection-insert' && dropTarget.connectionId === connection.id ? `is-drop-${dropTarget.placement}` : ''}`}
                      style={connectionTableGridStyle}
                    >
                      <Tooltip content={`拖动连接 ${connection.name}`} side="right">
                        <button
                          aria-label={`拖动连接 ${connection.name}`}
                          className="drag-handle"
                          onPointerDown={(event) => startConnectionManagerDrag(event, { type: 'connection', id: connection.id, label: connection.name })}
                          type="button"
                        >
                          <GripVertical size={14} />
                        </button>
                      </Tooltip>
                      <Tooltip content={connection.name} side="bottom">
                        <div className="connection-name-cell">
                          {/* 统一采用彩色矢量协议图标，尺寸放大至 19px，提升辨识度与列表视觉质感 */}
                          <span
                            aria-label={connection.protocol === 'rdp' ? t('connectionProtocolRdp') : t('connectionProtocolSsh')}
                            className="connection-type-icon"
                            role="img"
                          >
                            <ProtocolIcon protocol={connection.protocol} size={19} />
                          </span>
                          <span>{connection.name}</span>
                        </div>
                      </Tooltip>
                      <Tooltip content={connection.host} side="bottom">
                        <span>{connection.host}</span>
                      </Tooltip>
                      <Tooltip content={String(connection.port)} side="bottom">
                        <span>{connection.port}</span>
                      </Tooltip>
                      <Tooltip content={connection.username} side="bottom">
                        <span>{connection.username}</span>
                      </Tooltip>
                      {/* 最常用的“连接”保留文字便于一眼定位，其余动作用图标按钮收紧操作区，统一提示与无障碍名称保留含义。 */}
                      <div className="connection-table-actions">
                        <button className="ghost-button slim connection-table-connect" onClick={() => {
                          // 管理弹窗先关闭，再启动会话；避免连接建立时的状态刷新和弹窗布局同时竞争渲染。
                          onClose();
                          void openSession(connection.id);
                        }} type="button">
                          <Play size={13} /> {t('connect')}
                        </button>
                        <Tooltip content={t('edit')} side="top">
                          <button aria-label={t('edit')} className="icon-button tiny" onClick={() => openConnectionForm(connection)} type="button">
                            <Pencil size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip content={t('copy')} side="top">
                          <button aria-label={t('copy')} className="icon-button tiny" onClick={() => void duplicateConnection(connection.id, connection.groupPath)} type="button">
                            <Copy size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip content={t('delete')} side="top">
                          <button aria-label={t('delete')} className="icon-button tiny danger-button" onClick={() => void deleteConnection(connection.id)} type="button">
                            <Trash2 size={14} />
                          </button>
                        </Tooltip>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="empty-state">
                    {search ? t('connectionSearchEmpty') : selectedGroupPath ? t('noConnectionsInGroup') : t('connectionManagerEmpty')}
                  </div>
                )}
              </div>
            </div>
          </section>
        </div>
        {dragState ? (
          <div
            className="drag-preview"
            style={{ left: dragState.currentX + 10, top: dragState.currentY + 10 }}
          >
            <GripVertical size={13} />
            <span>{dragState.label}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
