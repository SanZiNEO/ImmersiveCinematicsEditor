package com.immersivecinematics.editor.webview;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import com.immersivecinematics.editor.Constants;
import org.lwjgl.PointerBuffer;
import org.lwjgl.system.MemoryStack;

import java.awt.Desktop;
import java.io.IOException;
import java.lang.reflect.Method;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.Charset;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.DirectoryStream;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

/**
 * 游戏内 WebUI 的宿主 RPC 实现：把浏览器侧的 storage / workspace / drafts / files /
 * shell / window / clipboard / flight 端口映射到真实文件系统与客户端线程。
 *
 * <p>路径边界：storage 只允许 {@code <gameRoot>/config/immersivecinematics-editor/webui-data/}
 * 下的四个固定 JSON 与 {@code themes/}；草稿在同级 {@code drafts/}；工作区默认
 * {@code <gameRoot>/immersive_cinematics}，脚本只允许 {@code scripts/} 下的 {@code .json}。
 * 所有相对路径先做词法归一，再做真实路径 containment，拒绝 {@code ..} 与指向边界外的
 * 符号链接。写入一律同目录临时文件 + 原子替换，不生成 {@code .bak}。</p>
 *
 * <p>线程：RPC 在 HTTP 工作线程执行；剪贴板 / 关窗 / 飞控必须回到客户端线程，通过构造时
 * 传入的 {@link Executor} 派发。原生文件对话框在独立守护线程执行，避免阻塞游戏线程；
 * TinyFileDialogs 不可用时安全返回 {@code null}。</p>
 */
public final class IngameHostHandler implements AutoCloseable {

    /** 与共享契约一致的注入版本。 */
    public static final String VERSION = "0.1.0-ingame";

    private static final Gson GSON = new GsonBuilder()
            .serializeNulls()
            .disableHtmlEscaping()
            .create();

    private static final Set<String> ROOT_STORAGE_FILES = Set.of(
            "preferences.json",
            "layout.json",
            "window-state.json",
            "graph-layout.json");

    private static final Set<String> SUBTITLE_EXTENSIONS = Set.of(".srt", ".vtt");
    private static final long MAX_READ_TEXT_BYTES = 256L * 1024L;
    private static final long MAX_SUBTITLE_BYTES = 2L * 1024L * 1024L;
    private static final long MAX_DRAFT_BYTES = 5L * 1024L * 1024L;
    private static final int MAX_DRAFT_COUNT = 50;
    private static final int MAX_SCRIPT_DEPTH = 16;
    private static final Pattern DRAFT_ID = Pattern.compile("[A-Za-z0-9._-]{1,128}");
    private static final Pattern INVALID_SEGMENT_CHARS = Pattern.compile("[<>:\"|?*\\u0000-\\u001f]");

    private static final AtomicInteger DIALOG_THREADS = new AtomicInteger();

    /** 客户端线程回调；实现方负责真正的界面动作。 */
    public interface Callbacks {

        /** 用户请求关闭窗口（尚未确认）。 */
        void requestClose();

        /** 未保存守卫取消本次关闭时调用。 */
        void cancelClose();

        /** 未保存守卫放行后的真正关闭。 */
        void confirmClose();

        /** 把文本写入系统剪贴板。 */
        void writeClipboard(String text);

        /**
         * 切换飞控。
         *
         * @return 切换后的飞控是否激活
         */
        boolean toggleFlight();
    }

    private final Path gameRoot;
    private final Path configRoot;
    private final Path storageRoot;
    private final Path draftsRoot;
    private final Path workspaceMarker;
    private final Executor clientExecutor;
    private final Callbacks callbacks;
    private final ExecutorService dialogExecutor;
    private final Set<Path> approvedPaths = ConcurrentHashMap.newKeySet();

    private final Object draftLock = new Object();
    private volatile Path workspaceRoot;

    public IngameHostHandler(Path gameRoot, Executor clientExecutor, Callbacks callbacks) {
        this.gameRoot = Objects.requireNonNull(gameRoot, "gameRoot").toAbsolutePath().normalize();
        this.configRoot = this.gameRoot.resolve("config").resolve("immersivecinematics-editor");
        this.storageRoot = this.configRoot.resolve("webui-data");
        this.draftsRoot = this.configRoot.resolve("drafts");
        this.workspaceMarker = this.configRoot.resolve("workspace.json");
        this.clientExecutor = Objects.requireNonNull(clientExecutor, "clientExecutor");
        this.callbacks = Objects.requireNonNull(callbacks, "callbacks");
        this.workspaceRoot = readWorkspaceRootOrDefault();
        this.dialogExecutor = Executors.newSingleThreadExecutor(new ThreadFactory() {
            @Override
            public Thread newThread(Runnable task) {
                Thread thread = new Thread(task,
                        "ic-webui-dialog-" + DIALOG_THREADS.incrementAndGet());
                thread.setDaemon(true);
                return thread;
            }
        });
    }

    // ========== 入口 ==========

    /**
     * 执行一条宿主 RPC。
     *
     * @param method 共享契约里的精确方法名
     * @param params 请求对象；缺省参数按空对象处理
     * @return 直接放进 {@code result} 的 JSON 值（无返回值时为 {@link JsonNull}）
     * @throws RpcException 参数非法或文件操作失败；消息会原样回到 WebUI
     */
    public JsonElement call(String method, JsonObject params) throws Exception {
        if (method == null || method.isBlank()) {
            throw new RpcException("缺少宿主方法名");
        }
        JsonObject input = params == null ? new JsonObject() : params;
        switch (method) {
            case "app.version":
                return new JsonPrimitive(VERSION);
            case "window.close": {
                runOnClient(callbacks::requestClose);
                return JsonNull.INSTANCE;
            }
            case "window.cancelClose": {
                runOnClient(callbacks::cancelClose);
                return JsonNull.INSTANCE;
            }
            case "window.confirmClose": {
                runOnClient(callbacks::confirmClose);
                return JsonNull.INSTANCE;
            }
            case "window.setBackground":
                // 游戏内没有独立窗口底色；页面自己应用主题。只做参数存在性检查。
                stringParam(input, "color", "");
                return JsonNull.INSTANCE;
            case "clipboard.writeText": {
                String text = stringParam(input, "text", null);
                if (text == null) {
                    throw new RpcException("clipboard.writeText 缺少文本");
                }
                runOnClient(() -> callbacks.writeClipboard(text));
                return JsonNull.INSTANCE;
            }
            case "shell.showItemInFolder":
                showItemInFolder(input);
                return JsonNull.INSTANCE;
            case "shell.openExternal":
                openExternal(input);
                return JsonNull.INSTANCE;
            case "storage.read":
                return readStorage(input);
            case "storage.write":
                writeStorage(input);
                return JsonNull.INSTANCE;
            case "storage.remove":
                removeStorage(input);
                return JsonNull.INSTANCE;
            case "storage.list":
                return listStorage(input, false);
            case "storage.listCorrupt":
                return listStorage(input, true);
            case "storage.exists":
                return new JsonPrimitive(storageExists(input));
            case "storage.revealUserData":
                revealUserData();
                return JsonNull.INSTANCE;
            case "workspace.root":
                return new JsonPrimitive(workspaceRoot.toString());
            case "workspace.setRoot":
                return new JsonPrimitive(setWorkspaceRoot(input));
            case "workspace.listScripts":
                return listScripts();
            case "workspace.readScript":
                return readScript(input);
            case "workspace.writeScript":
                writeScript(input);
                return JsonNull.INSTANCE;
            case "workspace.removeScript":
                removeScript(input);
                return JsonNull.INSTANCE;
            case "workspace.scriptStamps":
                return scriptStamps();
            case "workspace.scriptExists":
                return new JsonPrimitive(scriptExists(input));
            case "drafts.list":
                return listDrafts();
            case "drafts.read":
                return readDraft(input);
            case "drafts.write":
                writeDraft(input);
                return JsonNull.INSTANCE;
            case "drafts.remove":
                removeDraft(input);
                return JsonNull.INSTANCE;
            case "files.openScript":
                return nullable(openScriptDialog());
            case "files.openFolder":
                return nullable(openFolderDialog());
            case "files.saveScript":
                return nullable(saveScriptDialog(stringParam(input, "defaultPath", null)));
            case "files.importTheme":
                return nullable(importThemeDialog());
            case "files.readText":
                return nullable(readText(input));
            case "files.pickSubtitleFile":
                return pickSubtitleFile();
            case "files.readSubtitleFile":
                return readSubtitleFile(input);
            case "flight.toggle": {
                JsonObject result = new JsonObject();
                result.addProperty("active", toggleFlightOnClient());
                return result;
            }
            default:
                throw new RpcException("不支持的宿主方法: " + method);
        }
    }

    /** 当前工作区根；注入到 {@code __IC_INGAME_HOST__.workspaceRoot}。 */
    public String workspaceRoot() {
        return workspaceRoot.toString();
    }

    /** 停止对话框线程；幂等。 */
    @Override
    public void close() {
        dialogExecutor.shutdownNow();
    }

    // ========== 客户端线程 ==========

    private void runOnClient(Runnable action) {
        try {
            clientExecutor.execute(() -> {
                try {
                    action.run();
                } catch (RuntimeException | LinkageError failure) {
                    Constants.LOG.warn("IngameHostHandler client callback failed", failure);
                }
            });
        } catch (RejectedExecutionException failure) {
            Constants.LOG.warn("IngameHostHandler client executor rejected callback", failure);
        }
    }

    private boolean toggleFlightOnClient() {
        CompletableFuture<Boolean> future = new CompletableFuture<>();
        try {
            clientExecutor.execute(() -> {
                try {
                    future.complete(callbacks.toggleFlight());
                } catch (RuntimeException | LinkageError failure) {
                    future.completeExceptionally(failure);
                }
            });
            return Boolean.TRUE.equals(future.get(5L, TimeUnit.SECONDS));
        } catch (RejectedExecutionException | TimeoutException failure) {
            Constants.LOG.warn("IngameHostHandler flight toggle failed", failure);
            future.cancel(true);
            return false;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            future.cancel(true);
            return false;
        } catch (ExecutionException failure) {
            Constants.LOG.warn("IngameHostHandler flight toggle callback failed", failure.getCause());
            return false;
        }
    }

    // ========== window / shell / clipboard ==========

    private void showItemInFolder(JsonObject input) {
        String raw = stringParam(input, "path", null);
        if (raw == null || raw.isBlank()) {
            return;
        }
        Path target = absolutePathOrNull(raw);
        if (target == null || !isAllowedShellPath(target)) {
            return;
        }
        try {
            if (!Files.exists(target)) {
                return;
            }
            Path directory = Files.isDirectory(target) ? target : target.getParent();
            if (directory == null) {
                return;
            }
            if (Desktop.isDesktopSupported() && Desktop.getDesktop().isSupported(Desktop.Action.OPEN)) {
                Desktop.getDesktop().open(directory.toFile());
            }
        } catch (IOException | RuntimeException | LinkageError failure) {
            Constants.LOG.warn("IngameHostHandler showItemInFolder failed", failure);
        }
    }

    private void openExternal(JsonObject input) {
        String raw = stringParam(input, "url", null);
        if (raw == null || raw.isBlank()) {
            return;
        }
        try {
            URI uri = URI.create(raw);
            String scheme = uri.getScheme();
            // 只允许网页；file、自定义协议、shell 命令一律不交给 OS。
            if (scheme == null
                    || !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))) {
                return;
            }
            if (Desktop.isDesktopSupported() && Desktop.getDesktop().isSupported(Desktop.Action.BROWSE)) {
                Desktop.getDesktop().browse(uri);
            }
        } catch (IOException | RuntimeException | LinkageError failure) {
            Constants.LOG.warn("IngameHostHandler openExternal failed", failure);
        }
    }

    private boolean isAllowedShellPath(Path target) {
        Path absolute = target.toAbsolutePath().normalize();
        for (Path approved : approvedPaths) {
            if (absolute.equals(approved) || absolute.startsWith(approved)) {
                return true;
            }
        }
        try {
            Path real = absolute.toRealPath();
            if (real.startsWith(gameRoot.toRealPath())) {
                return true;
            }
            Path workspace = workspaceRoot.toAbsolutePath().normalize();
            if (real.startsWith(workspace)) {
                return true;
            }
            return Files.exists(configRoot, LinkOption.NOFOLLOW_LINKS)
                    && real.startsWith(configRoot.toRealPath());
        } catch (IOException | RuntimeException failure) {
            return false;
        }
    }

    private void revealUserData() {
        try {
            Files.createDirectories(storageRoot);
            if (Desktop.isDesktopSupported() && Desktop.getDesktop().isSupported(Desktop.Action.OPEN)) {
                Desktop.getDesktop().open(storageRoot.toFile());
            }
        } catch (IOException | RuntimeException | LinkageError failure) {
            Constants.LOG.warn("IngameHostHandler revealUserData failed", failure);
        }
    }

    // ========== storage ==========

    private JsonElement readStorage(JsonObject input) throws Exception {
        String name = stringParam(input, "name", null);
        Path target;
        try {
            target = storagePath(name, false);
        } catch (IOException failure) {
            throw new RpcException(failure.getMessage());
        }
        if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
            return JsonNull.INSTANCE;
        }
        try {
            return new JsonPrimitive(new String(Files.readAllBytes(target), StandardCharsets.UTF_8));
        } catch (IOException failure) {
            throw new RpcException("storage.read 失败: " + failure.getMessage());
        }
    }

    private void writeStorage(JsonObject input) throws Exception {
        String name = stringParam(input, "name", null);
        String text = stringParam(input, "text", null);
        if (text == null) {
            throw new RpcException("storage.write 缺少文本");
        }
        Path target;
        try {
            target = storagePath(name, true);
        } catch (IOException failure) {
            throw new RpcException(failure.getMessage());
        }
        try {
            atomicWrite(target, text.getBytes(StandardCharsets.UTF_8));
        } catch (IOException failure) {
            throw new RpcException("storage.write 失败: " + failure.getMessage());
        }
    }

    private void removeStorage(JsonObject input) throws Exception {
        String name = stringParam(input, "name", null);
        Path target;
        try {
            target = storagePath(name, false);
        } catch (IOException failure) {
            throw new RpcException(failure.getMessage());
        }
        try {
            if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
                throw new RpcException("storage.remove: 目标不是文件 " + name);
            }
            Files.deleteIfExists(target);
        } catch (IOException failure) {
            throw new RpcException("storage.remove 失败: " + failure.getMessage());
        }
    }

    private JsonElement listStorage(JsonObject input, boolean corruptOnly) throws Exception {
        String rawPrefix = stringParam(input, "prefix", "");
        String prefix = normalizeStoragePrefix(rawPrefix);
        if (prefix == null) {
            throw new RpcException("storage: 非法前缀 " + rawPrefix);
        }
        List<String> names = new ArrayList<>();
        try {
            collectStorageNames(prefix, corruptOnly, names);
        } catch (IOException failure) {
            throw new RpcException("storage.list 失败: " + failure.getMessage());
        }
        names.sort(Comparator.naturalOrder());
        JsonArray array = new JsonArray();
        for (String name : names) {
            array.add(name);
        }
        return array;
    }

    private boolean storageExists(JsonObject input) {
        String raw = stringParam(input, "path", null);
        Path path = absolutePathOrNull(raw);
        if (path == null) {
            return false;
        }
        return Files.exists(path);
    }

    private void collectStorageNames(String prefix, boolean corruptOnly, List<String> out)
            throws IOException {
        if (prefix.isEmpty()) {
            try (DirectoryStream<Path> stream = Files.newDirectoryStream(storageRoot)) {
                for (Path entry : stream) {
                    String name = entry.getFileName().toString();
                    if (Files.isDirectory(entry, LinkOption.NOFOLLOW_LINKS)
                            || Files.isSymbolicLink(entry)) {
                        continue;
                    }
                    if (corruptOnly ? isCorruptName(name) : ROOT_STORAGE_FILES.contains(name)) {
                        out.add(name);
                    }
                }
            } catch (IOException missing) {
                if (!Files.isDirectory(storageRoot)) {
                    return;
                }
                throw missing;
            }
            walkStorage(storageRoot.resolve("themes"), "themes", corruptOnly, out);
            return;
        }

        if (ROOT_STORAGE_FILES.contains(prefix)) {
            if (Files.isRegularFile(storageRoot.resolve(prefix), LinkOption.NOFOLLOW_LINKS)) {
                out.add(prefix);
            }
            return;
        }

        Path scope = storageRoot;
        String[] segments = prefix.split("/");
        for (String segment : segments) {
            scope = scope.resolve(segment);
        }
        assertInside(storageRoot, scope);
        if (Files.isDirectory(scope, LinkOption.NOFOLLOW_LINKS)) {
            walkStorage(scope, prefix, corruptOnly, out);
        } else if (Files.isRegularFile(scope, LinkOption.NOFOLLOW_LINKS)) {
            String base = scope.getFileName().toString();
            if (corruptOnly ? isCorruptName(base) : !isAuxiliaryName(base)) {
                out.add(prefix);
            }
        }
    }

    private void walkStorage(Path directory, String prefix, boolean corruptOnly, List<String> out)
            throws IOException {
        if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        Files.walkFileTree(directory, new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                if (!dir.equals(directory) && dir.getFileName().toString().startsWith(".")) {
                    return FileVisitResult.SKIP_SUBTREE;
                }
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                if (!attrs.isRegularFile() || attrs.isSymbolicLink()) {
                    return FileVisitResult.CONTINUE;
                }
                String name = file.getFileName().toString();
                if (name.startsWith(".")) {
                    return FileVisitResult.CONTINUE;
                }
                boolean include = corruptOnly ? isCorruptName(name) : !isAuxiliaryName(name);
                if (include) {
                    Path relative = directory.relativize(file);
                    out.add(prefix + "/" + relative.toString().replace('\\', '/'));
                }
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFileFailed(Path file, IOException failure) {
                return FileVisitResult.CONTINUE;
            }
        });
    }

    private static boolean isAuxiliaryName(String name) {
        return name.endsWith(".bak") || name.contains(".tmp-") || name.contains(".corrupt-");
    }

    private static boolean isCorruptName(String name) {
        return name.contains(".corrupt-");
    }

    private Path storagePath(String rawName, boolean write) throws IOException {
        String normalized = normalizeStorageName(rawName);
        if (normalized == null) {
            throw new IOException("storage: 非法文件名 " + rawName);
        }
        Path target = storageRoot;
        for (String segment : normalized.split("/")) {
            target = target.resolve(segment);
        }
        target = target.normalize();
        if (!target.startsWith(storageRoot)) {
            throw new IOException("storage: 路径越界 " + rawName);
        }
        if (write) {
            Files.createDirectories(storageRoot);
            // 先按“最近的已存在祖先”校验真实位置，再建目录；避免父级符号链接把
            // createDirectories 带到 storage 根之外。
            assertInside(storageRoot, target);
            Path parent = target.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            assertInside(storageRoot, target);
        } else if (Files.exists(storageRoot, LinkOption.NOFOLLOW_LINKS)) {
            assertInside(storageRoot, target);
        }
        return target;
    }

    private static String normalizeStorageName(String raw) {
        if (raw == null) {
            return null;
        }
        String name = raw.replace('\\', '/').trim();
        if (name.isEmpty() || name.length() > 512) {
            return null;
        }
        if (name.startsWith("/") || name.matches("^[A-Za-z]:.*")) {
            return null;
        }
        String[] segments = name.split("/", -1);
        for (String segment : segments) {
            if (!validSegment(segment)) {
                return null;
            }
        }
        if (segments.length == 1) {
            return ROOT_STORAGE_FILES.contains(name) ? name : null;
        }
        return "themes".equals(segments[0]) ? name : null;
    }

    private static String normalizeStoragePrefix(String raw) {
        if (raw == null) {
            return "";
        }
        String name = raw.replace('\\', '/').trim();
        while (name.startsWith("/")) {
            name = name.substring(1);
        }
        while (name.endsWith("/")) {
            name = name.substring(0, name.length() - 1);
        }
        if (name.isEmpty()) {
            return "";
        }
        if (name.length() > 512) {
            return null;
        }
        if (ROOT_STORAGE_FILES.contains(name)) {
            return name;
        }
        String[] segments = name.split("/", -1);
        for (String segment : segments) {
            if (!validSegment(segment)) {
                return null;
            }
        }
        return "themes".equals(segments[0]) ? name : null;
    }

    private static boolean validSegment(String segment) {
        if (segment == null || segment.isEmpty() || ".".equals(segment) || "..".equals(segment)) {
            return false;
        }
        if (INVALID_SEGMENT_CHARS.matcher(segment).find()) {
            return false;
        }
        return !segment.endsWith(".") && !segment.endsWith(" ");
    }

    // ========== drafts ==========

    private JsonElement listDrafts() throws Exception {
        JsonArray summaries = new JsonArray();
        if (!Files.isDirectory(draftsRoot, LinkOption.NOFOLLOW_LINKS)) {
            return summaries;
        }
        List<JsonObject> records = new ArrayList<>();
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(draftsRoot, "*.json")) {
            for (Path file : stream) {
                if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                        || Files.isSymbolicLink(file)) {
                    continue;
                }
                String fileName = file.getFileName().toString();
                if (isAuxiliaryName(fileName)) {
                    continue;
                }
                String id = fileName.substring(0, fileName.length() - ".json".length());
                if (!isValidDraftId(id)) {
                    continue;
                }
                JsonObject record = readDraftRecord(file);
                if (record == null) {
                    continue;
                }
                JsonObject summary = new JsonObject();
                summary.addProperty("draftId", record.get("draftId").getAsString());
                summary.addProperty("docId", record.get("docId").getAsString());
                if (record.has("sourcePath")) {
                    summary.addProperty("sourcePath", record.get("sourcePath").getAsString());
                }
                summary.addProperty("capturedAt", record.get("capturedAt").getAsString());
                summary.addProperty("docRevision", record.get("docRevision").getAsLong());
                summary.addProperty("hash", record.get("hash").getAsString());
                try {
                    summary.addProperty("bytes", Files.size(file));
                } catch (IOException ignored) {
                    summary.addProperty("bytes", 0L);
                }
                records.add(summary);
            }
        } catch (IOException failure) {
            throw new RpcException("drafts.list 失败: " + failure.getMessage());
        }
        records.sort((left, right) -> right.get("capturedAt").getAsString()
                .compareTo(left.get("capturedAt").getAsString()));
        for (JsonObject summary : records) {
            summaries.add(summary);
        }
        return summaries;
    }

    private JsonElement readDraft(JsonObject input) throws Exception {
        String id = stringParam(input, "draftId", null);
        if (!isValidDraftId(id)) {
            return JsonNull.INSTANCE;
        }
        Path file = draftPath(id);
        assertInside(draftsRoot, file);
        JsonObject record = readDraftRecord(file);
        return record == null ? JsonNull.INSTANCE : record;
    }

    private void writeDraft(JsonObject input) throws Exception {
        JsonElement rawRecord = input.get("record");
        if (rawRecord == null || !rawRecord.isJsonObject()) {
            // 兼容直接传记录对象的调用方；共享客户端使用 {record} 包装。
            rawRecord = input.has("version") ? input : null;
        }
        if (rawRecord == null || !rawRecord.isJsonObject()) {
            throw new RpcException("drafts.write 缺少 record");
        }
        JsonObject record = normalizeDraftRecord(rawRecord.getAsJsonObject());
        if (record == null) {
            throw new RpcException("drafts: 记录格式错误");
        }
        String id = record.get("draftId").getAsString();
        Path file = draftPath(id);
        byte[] bytes = GSON.toJson(record).getBytes(StandardCharsets.UTF_8);
        if (bytes.length > MAX_DRAFT_BYTES) {
            throw new RpcException("drafts: 单条草稿超过 5 MB，拒绝写入");
        }
        synchronized (draftLock) {
            try {
                Files.createDirectories(draftsRoot);
                assertInside(draftsRoot, file);
                boolean exists = Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS);
                if (!exists && countDrafts() >= MAX_DRAFT_COUNT) {
                    throw new RpcException("drafts: 草稿数量已达上限 50 条，拒绝新增");
                }
                atomicWrite(file, bytes);
            } catch (IOException failure) {
                throw new RpcException("drafts.write 失败: " + failure.getMessage());
            }
        }
    }

    private void removeDraft(JsonObject input) throws Exception {
        String id = stringParam(input, "draftId", null);
        if (!isValidDraftId(id)) {
            return;
        }
        Path file = draftPath(id);
        assertInside(draftsRoot, file);
        try {
            if (Files.isDirectory(file, LinkOption.NOFOLLOW_LINKS)) {
                throw new RpcException("drafts.remove: 目标不是文件 " + id);
            }
            Files.deleteIfExists(file);
        } catch (IOException failure) {
            throw new RpcException("drafts.remove 失败: " + failure.getMessage());
        }
    }

    private int countDrafts() throws IOException {
        if (!Files.isDirectory(draftsRoot, LinkOption.NOFOLLOW_LINKS)) {
            return 0;
        }
        int count = 0;
        try (DirectoryStream<Path> stream = Files.newDirectoryStream(draftsRoot, "*.json")) {
            for (Path file : stream) {
                String name = file.getFileName().toString();
                if (Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                        && !Files.isSymbolicLink(file)
                        && !isAuxiliaryName(name)
                        && isValidDraftId(name.substring(0, name.length() - ".json".length()))) {
                    count++;
                }
            }
        }
        return count;
    }

    private JsonObject readDraftRecord(Path file) {
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(file)) {
            return null;
        }
        try {
            if (Files.size(file) > MAX_DRAFT_BYTES) {
                return null;
            }
            String text = new String(Files.readAllBytes(file), StandardCharsets.UTF_8);
            JsonElement parsed = JsonParser.parseString(text);
            if (parsed == null || !parsed.isJsonObject()) {
                return null;
            }
            return normalizeDraftRecord(parsed.getAsJsonObject());
        } catch (IOException | RuntimeException malformed) {
            return null;
        }
    }

    private static JsonObject normalizeDraftRecord(JsonObject raw) {
        if (raw == null) {
            return null;
        }
        Long version = longValue(raw, "version");
        if (version == null || version != 1L) {
            return null;
        }
        String draftId = stringValue(raw, "draftId");
        if (!isValidDraftId(draftId)) {
            return null;
        }
        String docId = stringValue(raw, "docId");
        if (docId == null || docId.isEmpty()) {
            return null;
        }
        String capturedAt = stringValue(raw, "capturedAt");
        if (capturedAt == null || capturedAt.isEmpty()) {
            return null;
        }
        Double docRevision = numberValue(raw, "docRevision");
        if (docRevision == null || !Double.isFinite(docRevision) || docRevision < 0.0d) {
            return null;
        }
        String hash = stringValue(raw, "hash");
        if (hash == null || hash.isEmpty()) {
            return null;
        }
        String payload = stringValue(raw, "payload");
        if (payload == null) {
            return null;
        }
        String sourcePath = null;
        if (raw.has("sourcePath") && !raw.get("sourcePath").isJsonNull()) {
            sourcePath = stringValue(raw, "sourcePath");
            if (sourcePath == null) {
                return null;
            }
        }

        JsonObject out = new JsonObject();
        out.addProperty("version", 1);
        out.addProperty("draftId", draftId);
        out.addProperty("docId", docId);
        if (sourcePath != null) {
            out.addProperty("sourcePath", sourcePath);
        }
        out.addProperty("capturedAt", capturedAt);
        out.addProperty("docRevision", (long) Math.floor(docRevision));
        out.addProperty("hash", hash);
        out.addProperty("payload", payload);
        return out;
    }

    private static boolean isValidDraftId(String id) {
        return id != null && DRAFT_ID.matcher(id).matches();
    }

    private Path draftPath(String draftId) {
        return draftsRoot.resolve(draftId + ".json").normalize();
    }

    // ========== workspace ==========

    private Path readWorkspaceRootOrDefault() {
        Path fallback = gameRoot.resolve("immersive_cinematics").normalize();
        if (!Files.isRegularFile(workspaceMarker, LinkOption.NOFOLLOW_LINKS)) {
            return fallback;
        }
        try {
            JsonElement parsed = JsonParser.parseString(
                    new String(Files.readAllBytes(workspaceMarker), StandardCharsets.UTF_8));
            if (parsed == null || !parsed.isJsonObject()) {
                return fallback;
            }
            String raw = stringValue(parsed.getAsJsonObject(), "root");
            Path candidate = absolutePathOrNull(raw);
            return candidate == null ? fallback : candidate;
        } catch (IOException | RuntimeException malformed) {
            return fallback;
        }
    }

    private String setWorkspaceRoot(JsonObject input) throws Exception {
        String raw = stringParam(input, "path", null);
        if (raw == null || raw.isBlank()) {
            throw new RpcException("工作区: 必须提供路径");
        }
        if (isRemoteOrDevice(raw)) {
            throw new RpcException("工作区: 不支持远程或设备路径");
        }
        Path selected = absolutePathOrNull(raw);
        if (selected == null) {
            throw new RpcException("工作区: 必须是绝对路径");
        }
        boolean create = boolParam(input, "create", true);

        Path root;
        if ("scripts".equalsIgnoreCase(selected.getFileName() == null ? "" : selected.getFileName().toString())
                && selected.getParent() != null
                && "immersive_cinematics".equalsIgnoreCase(
                        selected.getParent().getFileName() == null
                                ? "" : selected.getParent().getFileName().toString())) {
            root = selected.getParent().normalize();
        } else if ("immersive_cinematics".equalsIgnoreCase(
                selected.getFileName() == null ? "" : selected.getFileName().toString())) {
            root = selected;
        } else if (Files.isDirectory(selected.resolve("scripts"))) {
            root = selected;
        } else {
            root = selected.resolve("immersive_cinematics").normalize();
        }

        if (isRemoteOrDevice(root.toString())) {
            throw new RpcException("工作区: 不支持远程或设备路径");
        }
        if (!create && !Files.isDirectory(root)) {
            throw new RpcException("工作区: 目录不存在；create:true 才能初始化");
        }
        try {
            if (create) {
                Files.createDirectories(root);
            }
            // create=false 只表示“目标目录必须已存在”，scripts/ 仍按既有语义补齐。
            Files.createDirectories(root.resolve("scripts"));
            Path realRoot = root.toRealPath();
            Path realScripts = root.resolve("scripts").toRealPath();
            if (!realScripts.startsWith(realRoot)) {
                throw new RpcException("工作区: scripts 目录经链接越出工作区");
            }
            JsonObject marker = new JsonObject();
            marker.addProperty("root", root.toString());
            Files.createDirectories(configRoot);
            assertInside(configRoot, workspaceMarker);
            atomicWrite(workspaceMarker, GSON.toJson(marker).getBytes(StandardCharsets.UTF_8));
        } catch (IOException failure) {
            throw new RpcException("工作区: " + failure.getMessage());
        }
        workspaceRoot = root;
        return root.toString();
    }

    private JsonElement listScripts() throws Exception {
        Path scripts = scriptsRoot();
        JsonArray array = new JsonArray();
        if (!Files.isDirectory(scripts)) {
            return array;
        }
        List<String> files = new ArrayList<>();
        try {
            Path realRoot = workspaceRoot.toRealPath();
            if (!scripts.toRealPath().startsWith(realRoot)) {
                throw new RpcException("工作区: scripts 目录经链接越出工作区");
            }
            Files.walkFileTree(scripts, Set.of(), MAX_SCRIPT_DEPTH, new SimpleFileVisitor<>() {
                @Override
                public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                    if (!dir.equals(scripts) && dir.getFileName().toString().startsWith(".")) {
                        return FileVisitResult.SKIP_SUBTREE;
                    }
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                    if (!attrs.isRegularFile() || attrs.isSymbolicLink()) {
                        return FileVisitResult.CONTINUE;
                    }
                    String name = file.getFileName().toString();
                    if (name.startsWith(".") || isAuxiliaryName(name)
                            || !name.toLowerCase(Locale.ROOT).endsWith(".json")) {
                        return FileVisitResult.CONTINUE;
                    }
                    files.add(scripts.relativize(file).toString().replace('\\', '/'));
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFileFailed(Path file, IOException failure) {
                    return FileVisitResult.CONTINUE;
                }
            });
        } catch (IOException failure) {
            throw new RpcException("workspace.listScripts 失败: " + failure.getMessage());
        }
        files.sort(Comparator.naturalOrder());
        for (String file : files) {
            array.add(file);
        }
        return array;
    }

    private JsonElement readScript(JsonObject input) throws Exception {
        String relative = stringParam(input, "path", null);
        Path target;
        try {
            target = resolveScript(relative, false);
        } catch (IOException failure) {
            throw new RpcException(failure.getMessage());
        }
        if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
            return JsonNull.INSTANCE;
        }
        try {
            String text = new String(Files.readAllBytes(target), StandardCharsets.UTF_8);
            JsonObject result = new JsonObject();
            result.addProperty("text", text);
            result.addProperty("stamp", stampOf(target));
            return result;
        } catch (IOException failure) {
            throw new RpcException("workspace.readScript 失败: " + failure.getMessage());
        }
    }

    private void writeScript(JsonObject input) throws Exception {
        String relative = stringParam(input, "path", null);
        String text = stringParam(input, "text", null);
        if (text == null) {
            throw new RpcException("工作区: 内容必须是字符串");
        }
        Path target;
        try {
            target = resolveScript(relative, true);
        } catch (IOException failure) {
            throw new RpcException(failure.getMessage());
        }
        try {
            atomicWrite(target, text.getBytes(StandardCharsets.UTF_8));
        } catch (IOException failure) {
            throw new RpcException("workspace.writeScript 失败: " + failure.getMessage());
        }
    }

    private void removeScript(JsonObject input) throws Exception {
        String relative = stringParam(input, "path", null);
        Path target;
        try {
            target = resolveScript(relative, false);
        } catch (IOException failure) {
            throw new RpcException(failure.getMessage());
        }
        try {
            if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
                throw new RpcException("workspace.removeScript: 目标不是文件 " + relative);
            }
            Files.deleteIfExists(target);
        } catch (IOException failure) {
            throw new RpcException("workspace.removeScript 失败: " + failure.getMessage());
        }
    }

    private JsonElement scriptStamps() throws Exception {
        Path scripts = scriptsRoot();
        JsonObject stamps = new JsonObject();
        if (!Files.isDirectory(scripts, LinkOption.NOFOLLOW_LINKS)) {
            return stamps;
        }
        JsonElement listed = listScripts();
        for (JsonElement element : listed.getAsJsonArray()) {
            String relative = element.getAsString();
            try {
                Path target = resolveScript(relative, false);
                if (Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
                    stamps.addProperty(relative, stampOf(target));
                }
            } catch (IOException ignored) {
                // 扫描与 stat 之间被删除：下次扫描自然消失。
            }
        }
        return stamps;
    }

    private boolean scriptExists(JsonObject input) throws Exception {
        String relative = stringParam(input, "path", null);
        if (normalizeScriptRelative(relative) == null) {
            return false;
        }
        try {
            Path target = resolveScript(relative, false);
            return Files.exists(target);
        } catch (BoundaryException boundary) {
            throw new RpcException(boundary.getMessage());
        } catch (IOException other) {
            return false;
        }
    }

    private Path scriptsRoot() {
        return workspaceRoot.resolve("scripts").normalize();
    }

    private Path resolveScript(String relativeRaw, boolean write) throws IOException {
        String relative = normalizeScriptRelative(relativeRaw);
        if (relative == null) {
            throw new IOException("工作区: 非法脚本路径 " + relativeRaw);
        }
        Path root = workspaceRoot.toAbsolutePath().normalize();
        Path scripts = root.resolve("scripts").normalize();
        Path target = scripts;
        for (String segment : relative.split("/")) {
            target = target.resolve(segment);
        }
        target = target.normalize();
        if (!target.startsWith(scripts)) {
            throw new IOException("工作区: 路径越界 " + relative);
        }
        if (write) {
            Files.createDirectories(scripts);
        }
        if (!Files.exists(scripts, LinkOption.NOFOLLOW_LINKS)) {
            return target;
        }
        Path realRoot = root.toRealPath();
        Path realScripts = scripts.toRealPath();
        if (!realScripts.startsWith(realRoot)) {
            throw new BoundaryException("工作区: scripts 目录经链接越出工作区");
        }
        Path parent = target.getParent();
        // 建目录前先用最近的已存在祖先校验真实位置，避免父级符号链接把写入带到工作区外。
        Path existing = nearestExisting(parent);
        if (existing != null) {
            Path realExisting = existing.toRealPath();
            if (!realExisting.startsWith(realScripts)) {
                throw new BoundaryException("工作区: 脚本路径经链接越出工作区");
            }
        }
        if (write && parent != null) {
            Files.createDirectories(parent);
        }
        if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
            Path realTarget = target.toRealPath();
            if (!realTarget.startsWith(realScripts)) {
                throw new BoundaryException("工作区: 脚本路径经链接越出工作区");
            }
        }
        if (write && parent != null) {
            Path realParent = parent.toRealPath();
            if (!realParent.startsWith(realScripts)) {
                throw new BoundaryException("工作区: 脚本路径经链接越出工作区");
            }
        }
        return target;
    }

    private static String normalizeScriptRelative(String raw) {
        if (raw == null) {
            return null;
        }
        String text = raw.replace('\\', '/').trim();
        if (text.isEmpty() || text.length() > 512) {
            return null;
        }
        if (!text.toLowerCase(Locale.ROOT).endsWith(".json")) {
            return null;
        }
        if (text.startsWith("/") || text.matches("^[A-Za-z]:.*")) {
            return null;
        }
        String[] segments = text.split("/", -1);
        for (String segment : segments) {
            if (!validSegment(segment)) {
                return null;
            }
        }
        return String.join("/", segments);
    }

    private static String stampOf(Path target) throws IOException {
        return Files.getLastModifiedTime(target, LinkOption.NOFOLLOW_LINKS).toMillis()
                + ":" + Files.size(target);
    }

    // ========== 文件对话框 ==========

    private String openScriptDialog() {
        return withDialog(() -> openFileDialog("打开脚本", workspaceRoot.toString(), "*.json"));
    }

    private String openFolderDialog() {
        return withDialog(() -> selectFolderDialog("打开项目文件夹", workspaceRoot.toString()));
    }

    private String saveScriptDialog(String defaultPath) {
        return withDialog(() -> saveFileDialog("保存脚本",
                defaultPath == null || defaultPath.isBlank() ? workspaceRoot.toString() : defaultPath,
                "*.json"));
    }

    private String importThemeDialog() {
        return withDialog(() -> openFileDialog("导入主题",
                configRoot.resolve("webui-data").resolve("themes").toString(), "*.json"));
    }

    /**
     * 在独立守护线程运行原生对话框；TinyFileDialogs / 原生库不可用时返回 {@code null}，
     * 绝不把失败伪装成用户选择。
     */
    private String withDialog(DialogSupplier supplier) {
        try {
            return dialogExecutor.submit(() -> {
                try {
                    String result = supplier.get();
                    if (result == null || result.isBlank()) {
                        return null;
                    }
                    Path path = absolutePathOrNull(result);
                    if (path == null) {
                        return null;
                    }
                    approvedPaths.add(path);
                    return path.toString();
                } catch (LinkageError | Exception failure) {
                    Constants.LOG.warn("IngameHostHandler native dialog unavailable", failure);
                    return null;
                }
            }).get();
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return null;
        } catch (ExecutionException | RejectedExecutionException failure) {
            return null;
        }
    }

    private interface DialogSupplier {
        String get() throws Exception;
    }

    private static String openFileDialog(String title, String defaultPath, String... patterns)
            throws Exception {
        Class<?> tinyfd = tinyfdClass();
        Method method = tinyfd.getMethod("tinyfd_openFileDialog",
                CharSequence.class, CharSequence.class, PointerBuffer.class,
                CharSequence.class, boolean.class);
        try (MemoryStack stack = MemoryStack.stackPush()) {
            PointerBuffer filters = stack.mallocPointer(patterns.length);
            for (int index = 0; index < patterns.length; index++) {
                filters.put(index, stack.UTF8(patterns[index]));
            }
            Object result = method.invoke(null, title, defaultPath, filters, "文件", false);
            return result == null ? null : result.toString();
        }
    }

    private static String saveFileDialog(String title, String defaultPath, String pattern)
            throws Exception {
        Class<?> tinyfd = tinyfdClass();
        Method method = tinyfd.getMethod("tinyfd_saveFileDialog",
                CharSequence.class, CharSequence.class, PointerBuffer.class, CharSequence.class);
        try (MemoryStack stack = MemoryStack.stackPush()) {
            PointerBuffer filters = stack.mallocPointer(1);
            filters.put(0, stack.UTF8(pattern));
            Object result = method.invoke(null, title, defaultPath, filters, "文件");
            return result == null ? null : result.toString();
        }
    }

    private static String selectFolderDialog(String title, String defaultPath) throws Exception {
        Method method = tinyfdClass().getMethod("tinyfd_selectFolderDialog",
                CharSequence.class, CharSequence.class);
        Object result = method.invoke(null, title, defaultPath);
        return result == null ? null : result.toString();
    }

    private static Class<?> tinyfdClass() throws ClassNotFoundException {
        return Class.forName("org.lwjgl.util.tinyfd.TinyFileDialogs",
                true, IngameHostHandler.class.getClassLoader());
    }

    // ========== files.readText / subtitles ==========

    private String readText(JsonObject input) {
        String raw = stringParam(input, "path", null);
        Path path = absolutePathOrNull(raw);
        if (path == null) {
            return null;
        }
        String name = path.getFileName() == null ? "" : path.getFileName().toString();
        if (!name.toLowerCase(Locale.ROOT).endsWith(".json")) {
            return null;
        }
        try {
            if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(path)) {
                return null;
            }
            if (Files.size(path) > MAX_READ_TEXT_BYTES) {
                return null;
            }
            return new String(Files.readAllBytes(path), StandardCharsets.UTF_8);
        } catch (IOException | RuntimeException failure) {
            return null;
        }
    }

    private JsonElement pickSubtitleFile() {
        String pathText = withDialog(() -> openFileDialog("导入字幕",
                workspaceRoot.toString(), "*.srt", "*.vtt"));
        if (pathText == null || pathText.isBlank()) {
            return JsonNull.INSTANCE;
        }
        Path path = absolutePathOrNull(pathText);
        if (path == null) {
            return JsonNull.INSTANCE;
        }
        JsonObject picked = new JsonObject();
        picked.addProperty("path", path.toString());
        picked.addProperty("name", path.getFileName() == null ? "" : path.getFileName().toString());
        return picked;
    }

    private JsonElement readSubtitleFile(JsonObject input) {
        String raw = stringParam(input, "path", null);
        Path path = absolutePathOrNull(raw);
        if (path == null) {
            return subtitleRejected("extension");
        }
        String name = path.getFileName() == null ? "" : path.getFileName().toString();
        int dot = name.lastIndexOf('.');
        String extension = dot < 0 ? "" : name.substring(dot).toLowerCase(Locale.ROOT);
        if (!SUBTITLE_EXTENSIONS.contains(extension)) {
            return subtitleRejected("extension");
        }
        if (!isApprovedSubtitlePath(path)) {
            return subtitleRejected("extension");
        }
        try {
            if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(path)) {
                return subtitleRejected("not-a-file");
            }
            if (Files.size(path) > MAX_SUBTITLE_BYTES) {
                return subtitleRejected("size");
            }
        } catch (IOException | RuntimeException failure) {
            return subtitleRejected("not-a-file");
        }

        String requested = stringParam(input, "encoding", null);
        boolean forced = "utf-8".equals(requested) || "gb18030".equals(requested);
        String forcedEncoding = forced ? requested : null;
        byte[] bytes;
        try {
            bytes = Files.readAllBytes(path);
        } catch (IOException | RuntimeException failure) {
            return subtitleRejected("not-a-file");
        }
        Decoded decoded = decodeSubtitle(bytes, forcedEncoding);
        if (decoded == null) {
            if (!forced) {
                JsonObject needs = new JsonObject();
                needs.addProperty("status", "needs-encoding");
                needs.addProperty("path", path.toString());
                needs.addProperty("name", name);
                return needs;
            }
            JsonObject failed = new JsonObject();
            failed.addProperty("status", "decode-failed");
            return failed;
        }
        JsonObject ok = new JsonObject();
        ok.addProperty("status", "ok");
        ok.addProperty("path", path.toString());
        ok.addProperty("name", name);
        ok.addProperty("text", decoded.text);
        ok.addProperty("encoding", decoded.encoding);
        return ok;
    }

    private static JsonObject subtitleRejected(String reason) {
        JsonObject rejected = new JsonObject();
        rejected.addProperty("status", "rejected");
        rejected.addProperty("reason", reason);
        return rejected;
    }

    private boolean isApprovedSubtitlePath(Path path) {
        Path absolute = path.toAbsolutePath().normalize();
        for (Path approved : approvedPaths) {
            if (absolute.equals(approved) || absolute.startsWith(approved)) {
                return true;
            }
        }
        try {
            Path real = absolute.toRealPath();
            return real.startsWith(gameRoot.toRealPath())
                    || real.startsWith(workspaceRoot.toAbsolutePath().normalize());
        } catch (IOException | RuntimeException failure) {
            return false;
        }
    }

    private static Decoded decodeSubtitle(byte[] bytes, String forcedEncoding) {
        if (bytes.length >= 3
                && (bytes[0] & 0xFF) == 0xEF && (bytes[1] & 0xFF) == 0xBB && (bytes[2] & 0xFF) == 0xBF) {
            String text = strictDecode(bytes, 3, StandardCharsets.UTF_8);
            return text == null ? null : new Decoded(text, "utf-8");
        }
        if (bytes.length >= 2 && (bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xFE) {
            String text = strictDecode(bytes, 2, StandardCharsets.UTF_16LE);
            return text == null ? null : new Decoded(text, "utf-16le");
        }
        if (bytes.length >= 2 && (bytes[0] & 0xFF) == 0xFE && (bytes[1] & 0xFF) == 0xFF) {
            String text = strictDecode(bytes, 2, StandardCharsets.UTF_16BE);
            return text == null ? null : new Decoded(text, "utf-16be");
        }
        Charset charset = "gb18030".equals(forcedEncoding)
                ? Charset.forName("GB18030") : StandardCharsets.UTF_8;
        String text = strictDecode(bytes, 0, charset);
        return text == null ? null : new Decoded(text, charset == StandardCharsets.UTF_8
                ? "utf-8" : "gb18030");
    }

    private static String strictDecode(byte[] bytes, int offset, Charset charset) {
        try {
            return charset.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes, offset, bytes.length - offset))
                    .toString();
        } catch (CharacterCodingException failure) {
            return null;
        }
    }

    private record Decoded(String text, String encoding) {
    }

    // ========== 路径与原子写 ==========

    private static Path absolutePathOrNull(String raw) {
        if (raw == null || raw.isBlank() || isRemoteOrDevice(raw)) {
            return null;
        }
        try {
            Path path = Paths.get(raw.trim());
            if (!path.isAbsolute() || hasTraversal(raw)) {
                return null;
            }
            return path.toAbsolutePath().normalize();
        } catch (RuntimeException failure) {
            return null;
        }
    }

    private static boolean hasTraversal(String raw) {
        String text = raw.replace('\\', '/');
        for (String segment : text.split("/", -1)) {
            if ("..".equals(segment)) {
                return true;
            }
        }
        return false;
    }

    private static boolean isRemoteOrDevice(String raw) {
        if (raw == null) {
            return false;
        }
        String text = raw.trim().replace('/', '\\');
        return text.startsWith("\\\\");
    }

    private static Path nearestExisting(Path start) {
        Path current = start;
        while (current != null) {
            if (Files.exists(current, LinkOption.NOFOLLOW_LINKS)) {
                return current;
            }
            current = current.getParent();
        }
        return null;
    }

    /**
     * 目标真实路径必须落在 {@code base} 真实路径内；不存在的末级按最近的已存在祖先判断，
     * 因此符号链接指向边界外时在创建文件前就会被拒绝。
     */
    private static void assertInside(Path base, Path target) throws IOException {
        Path absoluteBase = base.toAbsolutePath().normalize();
        Path absoluteTarget = target.toAbsolutePath().normalize();
        if (!absoluteTarget.startsWith(absoluteBase)) {
            throw new BoundaryException("路径越界: " + absoluteTarget);
        }
        if (!Files.exists(absoluteBase, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        Path realBase = absoluteBase.toRealPath();
        Path existing = nearestExisting(absoluteTarget);
        if (existing != null) {
            Path realExisting = existing.toRealPath();
            if (!realExisting.startsWith(realBase)) {
                throw new BoundaryException("符号链接越界: " + absoluteTarget);
            }
        }
        if (Files.exists(absoluteTarget, LinkOption.NOFOLLOW_LINKS)) {
            Path realTarget = absoluteTarget.toRealPath();
            if (!realTarget.startsWith(realBase)) {
                throw new BoundaryException("符号链接越界: " + absoluteTarget);
            }
        }
    }

    /** 同目录临时文件 + 原子替换；失败尽力清理临时文件，不生成备份。 */
    private static void atomicWrite(Path target, byte[] bytes) throws IOException {
        Path parent = target.getParent();
        if (parent == null) {
            throw new IOException("目标缺少父目录: " + target);
        }
        Files.createDirectories(parent);
        Path temporary = Files.createTempFile(parent, ".ic-webui-", ".tmp");
        try {
            Files.write(temporary, bytes, StandardOpenOption.TRUNCATE_EXISTING, StandardOpenOption.WRITE);
            try (java.nio.channels.FileChannel channel = java.nio.channels.FileChannel.open(
                    temporary, StandardOpenOption.WRITE)) {
                channel.force(true);
            }
            try {
                Files.move(temporary, target,
                        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException unsupported) {
                Files.move(temporary, target, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    // ========== JSON 参数 ==========

    private static String stringParam(JsonObject input, String key, String fallback) {
        String value = stringValue(input, key);
        return value == null ? fallback : value;
    }

    private static boolean boolParam(JsonObject input, String key, boolean fallback) {
        JsonElement element = input.get(key);
        if (element == null || !element.isJsonPrimitive()
                || !element.getAsJsonPrimitive().isBoolean()) {
            return fallback;
        }
        return element.getAsBoolean();
    }

    private static String stringValue(JsonObject object, String key) {
        JsonElement element = object.get(key);
        if (element == null || !element.isJsonPrimitive()
                || !element.getAsJsonPrimitive().isString()) {
            return null;
        }
        return element.getAsString();
    }

    private static Double numberValue(JsonObject object, String key) {
        JsonElement element = object.get(key);
        if (element == null || !element.isJsonPrimitive()
                || !element.getAsJsonPrimitive().isNumber()) {
            return null;
        }
        double value = element.getAsDouble();
        return Double.isFinite(value) ? value : null;
    }

    private static Long longValue(JsonObject object, String key) {
        Double value = numberValue(object, key);
        if (value == null) {
            return null;
        }
        long rounded = Math.round(value);
        return value == (double) rounded ? rounded : null;
    }

    private static JsonElement nullable(String value) {
        return value == null ? JsonNull.INSTANCE : new JsonPrimitive(value);
    }

    /** RPC 参数 / IO 失败；消息会原样进入 {@code {ok:false,error}}。 */
    static final class RpcException extends Exception {
        RpcException(String message) {
            super(message);
        }
    }

    /** 真实路径越出工作区；与普通 IO 区分，避免被当成「不存在」。 */
    private static final class BoundaryException extends IOException {
        BoundaryException(String message) {
            super(message);
        }
    }
}
