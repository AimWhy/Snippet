// 封装一个通用的作用域事务/状态回滚器
function draftMutation(targetObj) {
    const snapshot = structuredClone(targetObj);
    let committed = false;
    return {
        commit() { committed = true; },
        // 引擎在离开块级作用域的微秒级瞬间自动触发
        [Symbol.dispose]() {
            if (!committed) {
                Object.assign(targetObj, snapshot); // 未显式 commit，自动回滚脏数据！
            }
        }
    };
}

// 业务侧：复杂多步修改，任何一步校验失败抛错或提前 return，状态自动无痕复原
function updateProfile(userProfile, form) {
    using tx = draftMutation(userProfile);

    userProfile.name = form.name;
    validateName(userProfile.name); // 若此处 throw Error，userProfile 自动恢复原状

    userProfile.email = form.email;
    validateEmail(userProfile.email);

    tx.commit(); // 只有走到这里才真正落盘
}

