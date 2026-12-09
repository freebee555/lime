---@alias HttpMethod '"GET"'|'"POST"'|'"PUT"'|'"DELETE"'|'"PATCH"'|'"HEAD"'|'"OPTIONS"'

---@class FetchOptions
---@field method? HttpMethod HTTP请求方法，默认为"GET"
---@field headers? table<string, string> 请求头，键值对形式
---@field source? string 请求体内容
---@field connect_timeout? number 连接超时时间（秒）
---@field timeout? number 总超时时间（秒）
---@field [string] any 其他可能的选项（虽然curl不一定支持）

local is_windows = package.config:sub(1, 1) == "\\"
local req_seq = 0

local function shell_quote(value)
    if is_windows then
        return '"' .. tostring(value):gsub('"', '\\"') .. '"'
    end
    return "'" .. tostring(value):gsub("'", "'\"'\"'") .. "'"
end

---使用curl发送HTTP请求并获取响应
---@param url string 请求的URL
---@param op FetchOptions 请求选项
---@return integer? status_code HTTP状态码，失败时为nil
---@return string|nil response_body 响应体字符串，失败时为错误信息
local function fetch_text(url, op)
    op = op or {}
    local curl_bin = is_windows and "curl.exe" or "curl"
    local write_out = is_windows and '"\\n%{http_code}"' or "'\\n%{http_code}'"

    -- 构建 curl 命令
    local command = string.format("%s -s -w %s --request %s --url %s",
        curl_bin, write_out, shell_quote(op.method or "GET"), shell_quote(url))

    if type(op.connect_timeout) == "number" and op.connect_timeout > 0 then
        command = command .. string.format(" --connect-timeout %s", tostring(op.connect_timeout))
    end

    if type(op.timeout) == "number" and op.timeout > 0 then
        command = command .. string.format(" --max-time %s", tostring(op.timeout))
    end

    -- 添加 headers
    if op.headers then
        for k, v in pairs(op.headers) do
            command = command .. string.format(" --header %s", shell_quote(k .. ": " .. v))
        end
    end

    -- 添加请求体（Windows 下写临时文件以防 cmd.exe 转义问题和 UTF-8 编码损坏）
    local tmp_file = nil
    if op.source then
        if is_windows then
            req_seq = req_seq + 1
            local tmp_dir = os.getenv("TEMP") or os.getenv("TMP") or "."
            tmp_file = tmp_dir .. "\\lime_req_" .. tostring(req_seq) .. ".json"
            local f = io.open(tmp_file, "wb")
            if not f then
                return nil, "无法创建临时请求文件"
            end
            f:write(op.source)
            f:close()
            command = command .. string.format(" --data-binary %s", shell_quote("@" .. tmp_file))
        else
            command = command .. string.format(" --data %s", shell_quote(op.source))
        end
    end

    -- 执行 curl 命令
    local handle = io.popen(command)
    if not handle then
        if tmp_file then
            os.remove(tmp_file)
        end
        return nil, "无法执行 curl 命令"
    end

    local output = handle:read("*a")
    handle:close()
    if tmp_file then
        os.remove(tmp_file)
    end

    if not output or output == "" then
        return nil, "请求失败或超时"
    end

    output = output:gsub("\r\n", "\n")

    -- 解析输出，分离响应体和状态码
    local last_newline = output:find("\n[0-9][0-9][0-9]$")
    if last_newline then
        local response_body = output:sub(1, last_newline - 1)
        local status_code = tonumber(output:sub(last_newline + 1))
        return status_code, response_body
    else
        return nil, "无效的响应格式"
    end
end

return fetch_text
