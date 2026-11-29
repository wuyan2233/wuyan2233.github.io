---
title: "SMC 复现：让一段加密代码在运行时打印"
date: 2026-11-29
tags: [逆向, SMC]
---
> 本文只讲一个程序：把一段**加密的机器码**写进内存，运行时解密、补地址、改权限、刷缓存，
> 最后当成函数调用，打印 `This is a SMC test`。
>
> 环境：Windows x64 + MinGW-w64 gcc。已实跑通过。

---

## 0. 先看全景

整个程序就六步，和你写在代码开头的注释一一对应：

| 步骤 | 做什么 | 关键 API / 操作 | 原理一句话 |
|---|---|---|---|
| 1 | 把密文写进可读写内存 | `VirtualAlloc` + `memcpy` | 先要一块能写、但**还不能执行**的页 |
| 2 | 解密 | 逐字节 `^ 0xA7` | 异或可逆，密文变机器码 |
| 3 | 补地址 | `memcpy` 写 8 字节 | 字符串和 `printf` 的地址运行时才知道 |
| 4 | 改成可执行只读 | `VirtualProtect` | 页必须可执行，同时关掉可写（W^X） |
| 5 | 刷指令缓存 | `FlushInstructionCache` | 让 CPU 丢掉旧的取指结果 |
| 6 | 当函数调用 | 函数指针 + `()` | CPU 只认地址里的字节 |

内存状态变化：

| 阶段 | `mem` 里的内容 | 页权限 |
|---|---|---|
| `VirtualAlloc` 后 | 全 0（新页清零） | RW |
| `memcpy` 后 | 51 字节**密文** | RW |
| 解密后 | 机器码明文，两个地址还是 0 | RW |
| 补地址后 | 机器码 + 真实地址 | RW |
| `VirtualProtect` 后 | 不变 | **RX** |
| 调用时 | CPU 读这段明文执行 | RX |
| `VirtualFree` 后 | 地址被回收 | —— |

---

## 1. 完整代码

```c
/*
本次 SMC 加密的逻辑为
1. 将密文（当前为非代码）写入到申请的可读写内存中
2. 解密
3. 动态运行中完善地址（如 printf 与字符串地址）
4. 修改内存为可执行与可读
5. 刷新，更新代码
6. 运行正确逻辑
*/
#include <windows.h>
#include <stdio.h>
#include <string.h>
#include <stdint.h>

#define KEY      0xA7   /* 异或密钥 */
#define OFF_STR  6      /* mov rcx, imm64 的立即数在指令流里的偏移 */
#define OFF_FN   16     /* mov rax, imm64 的立即数偏移 */
#define STR_OFF  32     /* 字符串在页内的偏移 */

/* 密文（明文 ^ 0xA7），共 51 字节 */
static const unsigned char blob[] = {
    0xEF, 0x24, 0x4B, 0x8F, 0xEF, 0x1E, 0xA7, 0xA7,
    0xA7, 0xA7, 0xA7, 0xA7, 0xA7, 0xA7, 0xEF, 0x1F,
    0xA7, 0xA7, 0xA7, 0xA7, 0xA7, 0xA7, 0xA7, 0xA7,
    0x58, 0x77, 0xEF, 0x24, 0x63, 0x8F, 0x64, 0x37,
    0xF3, 0xCF, 0xCE, 0xD4, 0x87, 0xCE, 0xD4, 0x87,
    0xC6, 0x87, 0xF4, 0xEA, 0xE4, 0x87, 0xD3, 0xC2,
    0xD4, 0xD3, 0xA7,
};

int main(void)
{
    const SIZE_T n = sizeof blob;

    /* 1. 申请一块可读写内存，并把密文写进去 */
    void *mem = VirtualAlloc(NULL, n, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
    memcpy(mem, blob, n);
    unsigned char *p = (unsigned char *)mem;

    /* 2. 解密 */
    for (SIZE_T i = 0; i < n; i++)
        p[i] ^= KEY;

    /* 3. 算出字符串地址与 printf 地址，写回指令流 */
    uint64_t str_addr = (uint64_t)(uintptr_t)(p + STR_OFF);
    uint64_t fn_addr  = (uint64_t)(uintptr_t)&printf;
    memcpy(p + OFF_STR, &str_addr, 8);
    memcpy(p + OFF_FN,  &fn_addr,  8);

    /* 4. 改成可执行与可读 */
    DWORD old = 0;
    if (!VirtualProtect(mem, n, PAGE_EXECUTE_READ, &old)) {
        VirtualFree(mem, 0, MEM_RELEASE);
        return 1;
    }

    /* 5. 清缓存并刷新 */
    FlushInstructionCache(GetCurrentProcess(), mem, n);

    /* 6. 运行 */
    printf("stub say:");
    ((void (*)(void))mem)();
    printf("\n");

    VirtualFree(mem, 0, MEM_RELEASE);
    return 0;
}
```

编译运行：

```powershell
gcc -O2 -Wall -Wextra -o SMC.exe SMC.c
.\SMC.exe
# 输出：stub say:This is a SMC test
```

---

## 2. 第 1 步：申请可读写内存 + 写入密文

```c
void *mem = VirtualAlloc(NULL, n, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE);
memcpy(mem, blob, n);
unsigned char *p = (unsigned char *)mem;
```

**四个参数**

| 参数 | 值 | 含义 |
|---|---|---|
| 地址 | `NULL` | 让系统挑一块空闲地址 |
| 大小 | `n = 51` | 内核按 4 KB 一页给，实际占 64 KB 保留区 |
| 类型 | `MEM_RESERVE \| MEM_COMMIT` | 占住地址 + 分配物理页，一次完成 |
| 权限 | `PAGE_READWRITE` | **可读可写、不可执行** |

**为什么先不要执行权限**

因为下一步要往里写密文、解密、补地址，这些都需要写权限。如果一开始就给
`PAGE_EXECUTE_READWRITE`，也能跑，但这块内存会长期"又能写又能执行"，
是安全产品最敏感的特征。**先 RW 写、再 RX 执行**，这套做法叫 W^X。

**`p` 是什么**

`mem` 是 `void *`（无类型地址），不能写 `mem[i]`，也不能 `mem + 32`——编译器不知道一个元素多大。
先转成 `unsigned char *`（每元素 1 字节），才能按字节访问和做指针算术。

```c
unsigned char *p = (unsigned char *)mem;   /* 同一个地址，换成"字节数组"的视角 */
```

**这一步的坑**：`VirtualAlloc` 失败返回 `NULL`，要检查，否则下一行 `memcpy(NULL, ...)` 直接崩。

---

## 3. 第 2 步：解密

```c
for (SIZE_T i = 0; i < n; i++)
    p[i] ^= KEY;
```

`blob` 里的每个字节都是"明文 ^ 0xA7"。异或两次就还原：

```
明文  48 83 EC 28 48 B9 ...
key   A7 A7 A7 A7 A7 A7 ...
密文  EF 24 4B 8F EF 1E ...     ← blob 存的就是这一行
```

例如 `0x48 ^ 0xA7 = 0xEF`，反过来 `0xEF ^ 0xA7 = 0x48`。

**为什么改 `p` 而不是 `blob`**

`blob` 是 `const`，放在只读段（`.rdata`），硬写会崩。我们只把它**拷贝**到 `mem`，
然后改 `mem` 里的副本。

**这一步的坑**：key 写错、或 `n` 和实际长度不一致，解出来就是垃圾指令，
跳进去通常是 `0xC000001D`（非法指令）或 `0xC0000005`（访问违例）。

---

## 4. 第 3 步：动态完善地址

这是整个程序最关键、也最难懂的一步。

```c
uint64_t str_addr = (uint64_t)(uintptr_t)(p + STR_OFF);
uint64_t fn_addr  = (uint64_t)(uintptr_t)&printf;
memcpy(p + OFF_STR, &str_addr, 8);
memcpy(p + OFF_FN,  &fn_addr,  8);
```

### 4.1 为什么需要补

解出来的机器码长这样：

```
48 B9 00 00 00 00 00 00 00 00    mov rcx, <这里要填字符串地址>
48 B8 00 00 00 00 00 00 00 00    mov rax, <这里要填 printf 地址>
FF D0                             call rax
```

两个地址在**编译期都不可能知道**：

- 字符串在 `VirtualAlloc` 的页里，页地址每次运行都不同（ASLR）；
- `printf` 在 DLL 里，加载地址也每次不同。

所以密文里先留 8 个 0，运行时再填。

### 4.2 偏移是怎么算出来的

明文（解密后）的布局：

| 偏移 | 字节 | 汇编 | 说明 |
|---|---|---|---|
| 0 | `48 83 EC 28` | `sub rsp,0x28` | 32 字节 shadow space + 8 字节对齐 |
| 4 | `48 B9` | `mov rcx, imm64` | 后面跟 8 字节立即数 |
| **6** | 00×8 | ← 字符串地址 | **`OFF_STR = 6`** |
| 14 | `48 B8` | `mov rax, imm64` | 后面跟 8 字节立即数 |
| **16** | 00×8 | ← `printf` 地址 | **`OFF_FN = 16`** |
| 24 | `FF D0` | `call rax` | 调 printf |
| 26 | `48 83 C4 28` | `add rsp,0x28` | 恢复栈 |
| 30 | `C3` | `ret` | 返回 |
| 31 | `90` | NOP | 填充，让字符串 8 字节对齐 |
| **32** | `"This is a SMC test\0"` | 数据 | 19 字节，**`STR_OFF = 32`** |

`sub rsp,0x28` 在 C 代码里看不到，它藏在密文里——这是 stub 自己做的栈准备，
Win64 下调用 `printf` 之前必须留 32 字节 shadow space 并保持 16 字节对齐。

### 4.3 两步强制转换在干什么

```c
(uint64_t)(uintptr_t)(p + STR_OFF)
```

| 层 | 表达式 | 做了什么 |
|---|---|---|
| 1 | `p + 32` | 指针算术，得到字符串的地址 |
| 2 | `(uintptr_t)` | 把指针"读成整数"（标准保证能装下指针的整数类型） |
| 3 | `(uint64_t)` | 保证是 8 字节，好写进 `imm64` |

`&printf` 同理：函数地址 → 整数 → 8 字节。

这两层转换**不产生任何运行时运算**，机器码里通常就是一条 `mov` 或什么都没有——
它只是让编译器允许你把"地址"当"数字"用。

### 4.4 为什么用 `memcpy` 写 8 字节

```c
memcpy(p + OFF_STR, &str_addr, 8);
```

`p + 6` 只保证 2 字节对齐，不是 8 字节对齐。直接写 `*(uint64_t *)(p + 6) = str_addr`
在 C 里属于未定义行为（未对齐访问 + 严格别名）。`memcpy` 是标准做法，
编译器会把它优化成一条 `mov`，没有性能损失。

小端序会把 `0x000001A2B3C40020` 写成 `20 00 C4 B3 A2 01 00 00`，
CPU 读 `imm64` 时会按同样的小端规则还原。

**顺序很重要**：补地址必须在第 4 步"改成只读"**之前**，否则写只读页会 `0xC0000005`。

---

## 5. 第 4 步：改成可执行与可读

```c
DWORD old = 0;
if (!VirtualProtect(mem, n, PAGE_EXECUTE_READ, &old)) {
    VirtualFree(mem, 0, MEM_RELEASE);
    return 1;
}
```

| 参数 | 值 | 含义 |
|---|---|---|
| 地址 | `mem` | 要改的那块内存 |
| 大小 | `n` | 覆盖 51 字节（内核按页取整） |
| 新权限 | `PAGE_EXECUTE_READ` | 可执行、只读——能跑，不能再写 |
| 旧权限 | `&old` | 输出参数，收到原来的 `0x04`（RW） |

**为什么要改**：下一步要跳进去执行，页必须是"可执行"的。同时把"可写"关掉，
就是 W^X——同一时刻只允许"写"或"执行"其中一种。

**这一步的坑**：

- `old` 不能传 `NULL`，它是输出参数，传 `NULL` 直接崩；
- 改完再写会崩（`0xC0000005`），所以补地址一定要放在这之前；
- 权限是**整页**生效的，51 字节会让整页 4 KB 都变成 RX。

---

## 6. 第 5 步：刷新指令缓存

```c
FlushInstructionCache(GetCurrentProcess(), mem, n);
```

CPU 有指令缓存，可能还存着这块内存的旧内容（这里是全 0）。写完代码必须通知它"作废重取"。

- **x86-64**：处理器会侦测对指令缓存行的写入，同一核心上常常"不刷也能跑"——但那是运气；
  跨核心修改别人正在执行的代码时一定出问题。
- **ARM64**：没有这种硬件一致性，不刷**几乎必崩**（CPU 一直执行旧指令）。

所以正确做法是：**每次改完代码都刷**，代价可以忽略。

注意它要放在"补地址"之后，刷的是最终形态的代码页。

---

## 7. 第 6 步：运行

```c
printf("stub say:");
((void (*)(void))mem)();
printf("\n");
```

第二行拆开看：

```c
(void (*)(void))    /* 类型转换：把地址变成"无参无返回"的函数指针 */
mem                 /* 被转换的地址 */
()                  /* 调用它 */
```

CPU 执行时的完整过程：

```
call mem
  → sub rsp,0x28              留 shadow space、对齐栈
  → mov rcx, <字符串地址>      第一个参数
  → mov rax, <printf 地址>
  → call rax                  打印 "This is a SMC test"
  → add rsp,0x28
  → ret                       回到 printf("\n")
```

最后 `VirtualFree(mem, 0, MEM_RELEASE)` 把整块内存还给系统。
不能用 `free()`——它不是 `malloc` 分配的。

---

## 8. 这套流程和"给 exe 加壳"是什么关系

这个程序已经把壳的核心动作走完了：

| 这个例子 | 真实的壳 |
|---|---|
| 补 2 个地址 | 补重定位表里的几百个地址 |
| 解密 51 字节 | 解密整个 `.text` 节 |
| 代码是自己生成的 | 代码来自别人的 PE，要处理导入表、TLS、异常表 `.pdata` |
| 页是自己 `VirtualAlloc` 的 | 页是加载器映射的映象页，写入触发写时复制 |
| 入口是自己调用的 | 要改 `AddressOfEntryPoint`，让壳先跑 |

所以把这个程序跑通、改通，再看"失败模式总表"和"重定位修复"，就是加壳的入门路径。

---

## 9. 常见错误对照

| 现象 | 原因 | 修法 |
|---|---|---|
| `0xC0000005` | 写只读页（先 `VirtualProtect` 再补地址） | 调整顺序：解密 → 补地址 → 改 RX |
| `0xC0000005` | 跳到不可执行的页（忘了 `VirtualProtect`） | 补上第 4 步 |
| `0xC0000005` | 只补了一个地址，另一个还是 0 | 两个都要补 |
| `0xC000001D` | 密钥错 / 偏移错，解出垃圾指令 | 核对 `KEY`、`n`、`OFF_*` |
| 打印乱码后崩 | `rcx` 指向的不是字符串 | 检查 `STR_OFF` 是否等于 32 |
| 打印了但没换行 | 字符串里没有 `\n` | 调用后补 `printf("\n")` |
| ARM 上行为不变 | 没刷指令缓存 | `FlushInstructionCache` |
| 进程退出时报堆错误 | 用 `free()` 释放了 `VirtualAlloc` 的内存 | 用 `VirtualFree` |

---

## 10. 一句话总结

**SMC = 写一块可执行内存 + 让 CPU 看见新指令 + 把运行时才知道的地址填进指令流。**

这段 51 字节的代码之所以能跑，是因为：

- 解密后有合法的 x86-64 指令（`sub`/`mov`/`call`/`add`/`ret`）；
- 两个地址用 `imm64` 直接写进指令，没有相对寻址；
- 页按 W^X 流程管理：RW 写 → RX 执行；
- 执行前刷了指令缓存。
