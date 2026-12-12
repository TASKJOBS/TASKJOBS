app.post("/tasks", authenticateRequest, requireActiveUser, financialLimiter, async (req, res, next) => {
  try {
    return await executeIdempotent(req, res, "create_task", async () => {
      const firestore = getDb();
      const title = sanitizeString(req.body.title, "Task title", { min: 4, max: 120 });
      const description = sanitizeString(req.body.description, "Task description", { min: 10, max: 2000 });
      const reward = toSafeInt(req.body.reward, "Reward per worker", { min: 1, max: 1000000 });
      const totalWorkers = toSafeInt(req.body.totalWorkers, "Total workers", { min: 1, max: 1000 });
      const referenceProof1 = validateBase64ImageDataUrl(
        req.body.referenceProof1,
        "Task Reference Screenshot 1"
      );
      const referenceProof2 = validateBase64ImageDataUrl(
        req.body.referenceProof2,
        "Task Reference Screenshot 2"
      );

      const totalRequired = reward * totalWorkers;
      if (!Number.isSafeInteger(totalRequired) || totalRequired <= 0) {
        throw new HttpError(400, "INVALID_TOTAL", "Calculated diamond requirement is invalid.");
      }

      const uid = req.authUser.uid;
      const userRef = firestore.collection("users").doc(uid);
      const taskRef = firestore.collection("tasks").doc();

      await firestore.runTransaction(async (tx) => {
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists) {
          throw new HttpError(404, "USER_NOT_FOUND", "User profile not found.");
        }
        const userData = userSnap.data();
        if (userData.isBlocked) {
          throw new HttpError(403, "ACCOUNT_BLOCKED", "Account is blocked.");
        }

        const available = Number(userData.diamonds || 0);
        const held = Number(userData.heldDiamonds || 0);
        if (!Number.isInteger(available) || available < totalRequired) {
          throw new HttpError(
            400,
            "INSUFFICIENT_BALANCE",
            `Insufficient available diamonds. Required: ${totalRequired}, Available: ${available}.`
          );
        }

        tx.update(userRef, {
          diamonds: available - totalRequired,
          heldDiamonds: held + totalRequired,
          updatedAt: FieldValue.serverTimestamp()
        });

        tx.set(taskRef, {
          id: taskRef.id,
          title,
          description,
          referenceProof1,
          referenceProof2,
          reward,
          totalWorkers,
          filledWorkers: 0,
          reservedDiamonds: totalRequired,
          status: "active",
          posterId: uid,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });

        recordTransaction(tx, firestore, {
          userId: uid,
          type: "hold",
          amount: totalRequired,
          taskId: taskRef.id,
          description: `Held ${totalRequired} diamonds for task "${title}" (${totalWorkers} x ${reward})`,
          idempotencyKey: req.header("Idempotency-Key") || null
        });

        createNotification(tx, firestore, {
          userId: uid,
          title: "Task Published & Diamonds Held",
          message: `${totalRequired} diamonds were reserved in escrow for "${title}".`
        });
      });

      const createdSnap = await taskRef.get();
      return {
        status: 201,
        message: "Task created and diamonds reserved.",
        data: { task: { id: createdSnap.id, ...createdSnap.data() }, reservedDiamonds: totalRequired }
      };
    });
  } catch (err) {
    next(err);
  }
});
